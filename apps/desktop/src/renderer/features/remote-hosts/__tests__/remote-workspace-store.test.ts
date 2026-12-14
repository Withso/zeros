// Gate 2.6b: the window's remote workspace store. A missed stream message
// asks main for one resync at a time; feature-off, account or document
// changes drop everything; uncertain sends offer exactly what the host's
// evidence allows, scoped to their own destination; "Send prompt as new" only
// resends the original text of an outcome-unknown prompt, under a new id, and
// a workspace or chat creation is never sent under a new id.
import { describe, expect, it, vi } from "vitest";
import type { RemoteHostView, RemoteUncertainSend } from "../../../platform/bridge/remote-host-bridge";
import { RemoteWorkspaceStore, type RemoteWorkspaceBridge } from "../remote-workspace-store";
import { remoteUncertainCard, uncertainSendConcerns } from "../remote-uncertain-sends";

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const HOST = id(1), OTHER = id(2), BOOT = id(3), S1 = id(10), W1 = id(20), W2 = id(21), CHAT = id(22), TURN = id(23);
const view = (hostId = HOST): RemoteHostView => ({
  hostId, name: "studio.local", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: "SHA256:ssh", lastSeen: 1, repositoryLabels: {},
  connected: true, state: null, grant: { repositories: { web: ["read", "create-workspace", "run-agent"] } },
});
const hosts = (...listed: RemoteHostView[]) => ({ kind: "hosts" as const, enabled: true, hosts: listed });
const snapshot = { order: { bootId: BOOT, sequence: 1 }, workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false };
const sync = (stream = S1) => ({ kind: "sync" as const, hostId: HOST, stream, seq: 0, mode: "resynced" as const, snapshot, requests: [] });
const text = (seq: number, stream = S1) => ({
  kind: "event" as const, hostId: HOST, stream, seq, order: { bootId: BOOT, sequence: seq + 1 },
  event: { workspaceId: W1, chatId: CHAT, turnId: TURN, kind: "text", text: `t${seq}` },
});
const send = (status: RemoteUncertainSend["status"], destination: RemoteUncertainSend["destination"], n = 50, operation = "chats.upsert"): RemoteUncertainSend =>
  ({ operationId: id(n), operation, status, sentAt: 1, destination });
const inW1 = { kind: "workspace" as const, hostId: HOST, workspaceId: W1 };
const inWeb = { kind: "repository" as const, hostId: HOST, repositoryId: "web" };

function fake(change: Partial<RemoteWorkspaceBridge> = {}) {
  const listed: { sends: RemoteUncertainSend[] } = { sends: [] };
  const bridge = {
    resync: vi.fn(async () => ({ ok: true })),
    uncertain: vi.fn(async () => ({ sends: listed.sends, unreadable: 0 })),
    checkStatus: vi.fn(async () => ({ ok: true })),
    retry: vi.fn(async () => ({ ok: true })),
    dismiss: vi.fn(async () => ({ ok: true })),
    operate: vi.fn(async () => ({ ok: true })),
    ...change,
  };
  return { bridge, listed, store: new RemoteWorkspaceStore(bridge as unknown as RemoteWorkspaceBridge) };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("the remote workspace store's stream", () => {
  it("asks for one resync at a time on a gap, and keeps the content until the fresh snapshot arrives", async () => {
    let finish!: (value: { ok: boolean }) => void;
    const { store, bridge } = fake({ resync: vi.fn(() => new Promise<{ ok: boolean }>(resolve => (finish = resolve))) });
    store.apply(hosts(view()));
    store.apply(sync());
    store.apply(text(1));
    const before = store.getSnapshot().content[HOST];
    store.apply(text(3));
    store.apply(text(5));
    expect(bridge.resync).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().resyncing).toEqual([HOST]);
    expect(store.getSnapshot().content[HOST]).toBe(before);
    finish({ ok: true });
    await flush();
    expect(store.getSnapshot().resyncing).toEqual([]);
    store.apply(sync(id(11)));
    expect(store.getSnapshot().content[HOST]).toMatchObject({ stream: id(11), nextSeq: 1, live: {} });
  });

  it("drops a host's content when the resync is refused, so the next connection starts from a snapshot", async () => {
    const { store } = fake({ resync: vi.fn(async () => ({ ok: false, reason: "not-connected" })) });
    store.apply(hosts(view()));
    store.apply(sync());
    store.apply(text(2));
    await flush();
    expect(store.getSnapshot().content[HOST]).toBeUndefined();
  });

  it("drops everything when main reports the feature off or the store closes, and applies nothing that lands later", async () => {
    let finish!: (value: { sends: RemoteUncertainSend[]; unreadable: number }) => void;
    const { store } = fake({ uncertain: vi.fn(() => new Promise<{ sends: RemoteUncertainSend[]; unreadable: number }>(resolve => (finish = resolve))) });
    store.apply(hosts(view()));
    store.apply(sync());
    expect(store.getSnapshot().content[HOST]).toBeDefined();
    store.apply({ kind: "hosts", enabled: false, hosts: [] });
    expect(store.getSnapshot()).toEqual({ content: {}, uncertain: {}, unreadable: {}, resyncing: [] });
    finish({ sends: [send("unconfirmed", inW1)], unreadable: 0 });
    await flush();
    expect(store.getSnapshot().uncertain).toEqual({});
    store.close();
    store.apply(hosts(view()));
    store.apply(sync());
    expect(store.getSnapshot().content).toEqual({});
  });

  it("holds a host's first stream messages until main lists the host, and applies them only if it does", async () => {
    const { store, bridge } = fake();
    store.apply(sync());
    store.apply(text(1));
    expect(store.getSnapshot().content[HOST]).toBeUndefined();
    store.apply(hosts(view()));
    expect(store.getSnapshot().content[HOST]).toMatchObject({ stream: S1, nextSeq: 2 });
    expect(bridge.resync).not.toHaveBeenCalled();
    // Held for a host the next list leaves out: discarded; and a forgotten host gets nothing until listed again.
    store.apply({ ...sync(id(11)), hostId: OTHER });
    store.apply(hosts());
    store.apply(sync(id(12)));
    store.apply(hosts(view()));
    expect(store.getSnapshot().content).toEqual({});
    store.apply(sync(id(13)));
    expect(store.getSnapshot().content[HOST]).toMatchObject({ stream: id(13) });
    // Held for a host whose access already ended: never applied.
    store.apply({ ...sync(id(14)), hostId: OTHER });
    store.apply(hosts(view(), { ...view(OTHER), connected: false, state: "access-revoked" }));
    expect(store.getSnapshot().content[OTHER]).toBeUndefined();
  });

  it("keeps a disconnected host's content for the replay, and drops a host main no longer lists", async () => {
    const { store } = fake();
    store.apply(hosts(view(), view(OTHER)));
    store.apply(sync());
    store.apply(hosts({ ...view(), connected: false }, view(OTHER)));
    expect(store.getSnapshot().content[HOST]).toBeDefined();
    store.apply(hosts(view(OTHER)));
    expect(store.getSnapshot().content[HOST]).toBeUndefined();
  });
});

describe("the remote workspace store when access ends", () => {
  const PROMPT = { turnId: TURN, prompt: [{ type: "text", text: "Refactor the parser" }] };
  const unknownPrompt = (n = 60): RemoteUncertainSend => ({ ...send("outcome-unknown", inW1, n), operation: "AGENT_PROMPT" });

  /** A host with streamed content and one outcome-unknown prompt whose original text is kept. */
  async function streaming(options?: ConstructorParameters<typeof RemoteWorkspaceStore>[1]) {
    const operate = vi.fn(async () => ({ ok: false, reason: "outcome-unknown", operationId: id(60) }));
    const made = fake({ operate });
    const store = options ? new RemoteWorkspaceStore(made.bridge as unknown as RemoteWorkspaceBridge, options) : made.store;
    made.listed.sends = [unknownPrompt()];
    return { ...made, store, operate };
  }
  async function begin(store: RemoteWorkspaceStore, host: RemoteHostView = view()) {
    store.apply(hosts(host));
    store.apply(sync());
    store.apply(text(1));
    await store.operate(inW1, "AGENT_PROMPT", PROMPT);
    expect(store.getSnapshot().content[HOST]).toBeDefined();
    expect(store.cards(HOST, inW1)[0]!.actions).toContain("send-as-new");
  }

  const ended: Array<[string, RemoteHostView]> = [
    ["access was revoked", { ...view(), connected: false, state: "access-revoked" }],
    ["access expired, as reported", { ...view(), connected: false, state: "access-expired" }],
    ["access expired, by its grant", { ...view(), grant: { ...view().grant, expiresAt: 1 } }],
    ["the SSH key changed", { ...view(), sshKeyFingerprint: "SHA256:other" }],
    ["the SSH key needs verifying", { ...view(), connected: false, state: "verify-ssh-key" }],
    ["the device key changed", { ...view(), hostKeyFingerprint: "SHA256:other" }],
    ["permissions narrowed", { ...view(), grant: { repositories: { web: ["read"] } } }],
    ["permissions changed, as reported", { ...view(), connected: false, state: "permissions-changed" }],
  ];
  it.each(ended)("wipes content and kept prompts at once when %s, and never applies the old connection", async (_why, after) => {
    const { store, operate } = await streaming();
    await begin(store);
    store.apply(hosts(after));
    expect(store.getSnapshot().content[HOST]).toBeUndefined();
    expect(await store.sendAsNew(HOST, id(60))).toEqual({ ok: false, reason: "original-not-kept" });
    expect(operate).toHaveBeenCalledTimes(1);
    // Late messages of the connection made before access ended are not applied.
    store.apply(text(2));
    store.apply(sync());
    expect(store.getSnapshot().content[HOST]).toBeUndefined();
    // Usable again: only a new connection brings content back, and never the old one.
    store.apply(hosts({ ...after, state: null, connected: true, grant: view().grant }));
    store.apply(sync());
    expect(store.getSnapshot().content[HOST]).toBeUndefined();
    store.apply(sync(id(11)));
    expect(store.getSnapshot().content[HOST]).toMatchObject({ stream: id(11) });
  });

  it("keeps content and kept prompts over a plain disconnect, or a widened grant", async () => {
    const { store, operate } = await streaming();
    await begin(store);
    for (const state of ["unreachable", "host-not-running", "ssh-access-denied"] as const) store.apply(hosts({ ...view(), connected: false, state }));
    store.apply(hosts({ ...view(), grant: { repositories: { web: ["read", "create-workspace", "run-agent"], api: ["read"] } } }));
    expect(store.getSnapshot().content[HOST]).toMatchObject({ stream: S1 });
    store.apply(text(2));
    expect(store.getSnapshot().content[HOST]).toMatchObject({ nextSeq: 3 });
    operate.mockResolvedValueOnce({ ok: true, operationId: id(61) } as never);
    expect(await store.sendAsNew(HOST, id(60))).toEqual({ ok: true, operationId: id(61) });
  });

  it("ends access when the grant's expiry passes with no further report from main", async () => {
    let clock = 1_000;
    const timers: Array<{ at: number; run: () => void }> = [];
    const { store, operate } = await streaming({ now: () => clock, schedule: (at, run) => {
      const timer = { at, run };
      timers.push(timer);
      return () => timers.splice(timers.indexOf(timer), 1);
    } });
    await begin(store, { ...view(), grant: { ...view().grant, expiresAt: 5_000 } });
    expect(timers.map(timer => timer.at)).toEqual([5_000]);
    clock = 5_000;
    timers[0]!.run();
    expect(store.getSnapshot().content[HOST]).toBeUndefined();
    expect(await store.sendAsNew(HOST, id(60))).toEqual({ ok: false, reason: "original-not-kept" });
    store.apply(text(2));
    store.apply(sync(id(11)));
    expect(store.getSnapshot().content[HOST]).toBeUndefined();
    expect(operate).toHaveBeenCalledTimes(1);
  });

  it("never applies an uncertain-send list asked for before the host was forgotten, even once it is listed again", async () => {
    const answers: Array<(value: { sends: RemoteUncertainSend[]; unreadable: number }) => void> = [];
    const { store } = fake({ uncertain: vi.fn(() => new Promise<{ sends: RemoteUncertainSend[]; unreadable: number }>(resolve => answers.push(resolve))) });
    store.apply(hosts(view()));
    store.apply(hosts());
    answers[0]!({ sends: [send("unconfirmed", inW1)], unreadable: 1 });
    await flush();
    expect(store.getSnapshot().uncertain).toEqual({});
    expect(store.getSnapshot().unreadable).toEqual({});
    store.apply(hosts(view()));
    store.apply(hosts(view()));
    // The answer to the call made before the host was forgotten again is not applied; a later one is.
    const before = answers.length;
    store.apply(hosts());
    store.apply(hosts(view()));
    answers[before - 1]!({ sends: [send("unconfirmed", inW1, 70)], unreadable: 0 });
    await flush();
    expect(store.getSnapshot().uncertain[HOST]).toBeUndefined();
    answers[answers.length - 1]!({ sends: [send("sent", inW1, 71)], unreadable: 0 });
    await flush();
    expect(store.getSnapshot().uncertain[HOST]!.map(entry => entry.operationId)).toEqual([id(71)]);
  });

  it("keeps nothing from a send or resync that answers after access ended", async () => {
    let answer!: (value: { ok: boolean; reason?: string; operationId?: string }) => void;
    let resynced!: (value: { ok: boolean }) => void;
    const { store, listed } = fake({
      operate: vi.fn(() => new Promise<{ ok: boolean }>(resolve => (answer = resolve))),
      resync: vi.fn(() => new Promise<{ ok: boolean }>(resolve => (resynced = resolve))),
    });
    store.apply(hosts(view()));
    store.apply(sync());
    store.apply(text(2));
    expect(store.getSnapshot().resyncing).toEqual([HOST]);
    const sent = store.operate(inW1, "AGENT_PROMPT", PROMPT);
    store.apply(hosts({ ...view(), connected: false, state: "access-revoked" }));
    expect(store.getSnapshot().resyncing).toEqual([]);
    listed.sends = [unknownPrompt()];
    answer({ ok: false, reason: "outcome-unknown", operationId: id(60) });
    await sent;
    resynced({ ok: true });
    await flush();
    store.apply(hosts(view()));
    await flush();
    expect(store.getSnapshot().resyncing).toEqual([]);
    expect(store.cards(HOST, inW1)[0]!.actions).toEqual(["dismiss"]);
    expect(await store.sendAsNew(HOST, id(60))).toEqual({ ok: false, reason: "original-not-kept" });
  });
});

describe("uncertain sends in the window", () => {
  it("offers exactly what each piece of evidence allows", () => {
    const actions = (entry: RemoteUncertainSend, original = true) => remoteUncertainCard(entry, original);
    for (const operation of ["AGENT_PROMPT", "workspace.create", "chats.upsert"]) {
      const of = (status: RemoteUncertainSend["status"], destination: RemoteUncertainSend["destination"] = inW1) => send(status, destination, 50, operation);
      expect(actions(of("sent"))).toMatchObject({ state: "no-reply", actions: ["check-status"], duplicateWarning: false });
      // A missing receipt does not show the host never received it: only the identical request goes again.
      expect(actions(of("unconfirmed"))).toMatchObject({ state: "unconfirmed", actions: ["retry", "dismiss"], duplicateWarning: false });
      expect(actions(of("accepted"))).toMatchObject({ state: "running", actions: ["check-status"] });
      // May have run, original retained: never a new send, whatever the operation.
      expect(actions(of("may-have-run"))).toMatchObject({ actions: ["check-status", "dismiss"], restored: false, duplicateWarning: true });
      // Restored after a restart: no parameters, no destination, so no status lookup and nothing to resend.
      expect(actions(of("may-have-run", null))).toMatchObject({ state: "may-have-run", actions: ["dismiss"], restored: true });
      for (const status of ["unknown", "outcome-unknown"] as const) {
        // Send prompt as new only for a prompt with its original text here; never for a workspace or chat creation.
        expect(actions(of(status))).toMatchObject({
          state: "outcome-unknown", actions: operation === "AGENT_PROMPT" ? ["send-as-new", "dismiss"] : ["dismiss"], duplicateWarning: true,
        });
        expect(actions(of(status), false).actions).toEqual(["dismiss"]);
        expect(actions(of(status, null)).actions).toEqual(["dismiss"]);
      }
    }
  });

  it("scopes a send to its own workspace, or to its repository for a create, and never a restored one to a workspace", () => {
    expect(uncertainSendConcerns(send("sent", inW1), inW1)).toBe(true);
    expect(uncertainSendConcerns(send("sent", inW1), { ...inW1, workspaceId: W2 })).toBe(false);
    expect(uncertainSendConcerns(send("sent", inW1), { ...inW1, hostId: OTHER })).toBe(false);
    expect(uncertainSendConcerns(send("sent", inWeb), inWeb)).toBe(true);
    expect(uncertainSendConcerns(send("sent", inWeb), inW1)).toBe(false);
    expect(uncertainSendConcerns(send("may-have-run", null), inW1)).toBe(false);
  });

  it("lists cards per destination from main, and refreshes them after each follow-up", async () => {
    const { store, bridge, listed } = fake();
    listed.sends = [send("unconfirmed", inW1, 50), send("accepted", inWeb, 51), send("may-have-run", null, 52)];
    store.apply(hosts(view()));
    await flush();
    expect(store.cards(HOST).map(card => card.send.operationId)).toEqual([id(50), id(51), id(52)]);
    expect(store.cards(HOST, inW1).map(card => card.send.operationId)).toEqual([id(50)]);
    expect(store.cards(HOST, { ...inW1, workspaceId: W2 })).toEqual([]);
    listed.sends = [send("accepted", inWeb, 51), send("may-have-run", null, 52)];
    await store.retry(HOST, id(50));
    expect(bridge.retry).toHaveBeenCalledWith(HOST, id(50));
    expect(store.cards(HOST, inW1)).toEqual([]);
  });

  it("sends an outcome-unknown prompt's original text again under a new id, and only that", async () => {
    const operate = vi.fn(async () => ({ ok: false, reason: "outcome-unknown", operationId: id(60) }));
    const { store, listed } = fake({ operate });
    store.apply(hosts(view()));
    const params = { turnId: TURN, prompt: [{ type: "text", text: "Plan" }] };
    listed.sends = [send("outcome-unknown", inW1, 60, "AGENT_PROMPT")];
    expect(await store.operate(inW1, "AGENT_PROMPT", params)).toMatchObject({ reason: "outcome-unknown" });
    expect(store.cards(HOST, inW1)[0]!.actions).toEqual(["send-as-new", "dismiss"]);
    operate.mockResolvedValueOnce({ ok: true, operationId: id(61) } as never);
    expect(await store.sendAsNew(HOST, id(60))).toEqual({ ok: true, operationId: id(61) });
    expect(operate).toHaveBeenLastCalledWith(inW1, "AGENT_PROMPT", params);
    // Nothing else is ever resent: an id with no kept original, or a send that is not outcome-unknown.
    expect(await store.sendAsNew(HOST, id(99))).toEqual({ ok: false, reason: "original-not-kept" });
    listed.sends = [send("unconfirmed", inW1, 60, "AGENT_PROMPT")];
    await store.refreshUncertain(HOST);
    expect(await store.sendAsNew(HOST, id(60))).toEqual({ ok: false, reason: "not-outcome-unknown" });
    listed.sends = [send("may-have-run", inW1, 60, "AGENT_PROMPT")];
    await store.refreshUncertain(HOST);
    expect(await store.sendAsNew(HOST, id(60))).toEqual({ ok: false, reason: "not-outcome-unknown" });
    // Dismissed: the original text goes with it.
    listed.sends = [];
    await store.dismiss(HOST, id(60));
    listed.sends = [send("outcome-unknown", inW1, 60, "AGENT_PROMPT")];
    await store.refreshUncertain(HOST);
    expect(store.cards(HOST, inW1)[0]!.actions).toEqual(["dismiss"]);
    expect(operate).toHaveBeenCalledTimes(2);
  });

  it("never sends a workspace or chat creation again under a new id, and keeps no request for one", async () => {
    const cases = [
      { operation: "workspace.create", destination: inWeb, params: { workspaceId: W2 } },
      { operation: "chats.upsert", destination: inW1, params: { chat: { chatId: CHAT, title: "Plan" } } },
    ];
    for (const [n, { operation, destination, params }] of cases.entries()) {
      const operate = vi.fn(async () => ({ ok: false, reason: "outcome-unknown", operationId: id(80 + n) }));
      const { store, listed } = fake({ operate });
      store.apply(hosts(view()));
      listed.sends = [send("outcome-unknown", destination, 80 + n, operation)];
      expect(await store.operate(destination, operation, params)).toMatchObject({ reason: "outcome-unknown" });
      expect(store.cards(HOST, destination)[0]!.actions).toEqual(["dismiss"]);
      expect(await store.sendAsNew(HOST, id(80 + n))).toMatchObject({ ok: false });
      // Even listed as a prompt, a kept creation is never sent under a new id.
      listed.sends = [send("outcome-unknown", destination, 80 + n, "AGENT_PROMPT")];
      await store.refreshUncertain(HOST);
      expect(await store.sendAsNew(HOST, id(80 + n))).toMatchObject({ ok: false });
      expect(operate).toHaveBeenCalledTimes(1);
    }
  });
});
