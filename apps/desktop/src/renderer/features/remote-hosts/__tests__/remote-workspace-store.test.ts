// Gate 2.6b: the window's remote workspace store. A missed stream message
// asks main for one resync at a time; feature-off, account or document
// changes drop everything; uncertain sends offer exactly what the host's
// evidence allows, scoped to their own destination; "Send as new" only
// resends the original text of an outcome-unknown operation, under a new id.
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
const send = (status: RemoteUncertainSend["status"], destination: RemoteUncertainSend["destination"], n = 50): RemoteUncertainSend =>
  ({ operationId: id(n), operation: "chats.upsert", status, sentAt: 1, destination });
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
    expect(actions(send("sent", inW1))).toMatchObject({ state: "no-reply", actions: ["check-status"], duplicateWarning: false });
    expect(actions(send("unconfirmed", inW1))).toMatchObject({ state: "never-received", actions: ["retry", "dismiss"], duplicateWarning: false });
    expect(actions(send("accepted", inW1))).toMatchObject({ state: "running", actions: ["check-status"] });
    for (const status of ["unknown", "outcome-unknown"] as const) {
      expect(actions(send(status, inW1))).toMatchObject({ state: "outcome-unknown", actions: ["send-as-new", "dismiss"], duplicateWarning: true });
      // Never a same-id retry, and no Send as new without the original text.
      expect(actions(send(status, inW1), false).actions).toEqual(["dismiss"]);
    }
    // Restored after a restart: no parameters, no destination, so no status lookup and nothing to resend.
    expect(actions(send("may-have-run", null))).toMatchObject({ state: "may-have-run", actions: ["dismiss"], restored: true });
    expect(actions(send("may-have-run", inW1))).toMatchObject({ actions: ["check-status", "dismiss"], restored: false });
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

  it("sends an outcome-unknown operation's original text again under a new id, and only that", async () => {
    const operate = vi.fn(async () => ({ ok: false, reason: "outcome-unknown", operationId: id(60) }));
    const { store, listed } = fake({ operate });
    store.apply(hosts(view()));
    const params = { chat: { chatId: CHAT, title: "Plan" } };
    listed.sends = [send("outcome-unknown", inW1, 60)];
    expect(await store.operate(inW1, "chats.upsert", params)).toMatchObject({ reason: "outcome-unknown" });
    expect(store.cards(HOST, inW1)[0]!.actions).toEqual(["send-as-new", "dismiss"]);
    operate.mockResolvedValueOnce({ ok: true, operationId: id(61) } as never);
    expect(await store.sendAsNew(HOST, id(60))).toEqual({ ok: true, operationId: id(61) });
    expect(operate).toHaveBeenLastCalledWith(inW1, "chats.upsert", params);
    // Nothing else is ever resent: an id with no kept original, or a send that is not outcome-unknown.
    expect(await store.sendAsNew(HOST, id(99))).toEqual({ ok: false, reason: "original-not-kept" });
    listed.sends = [send("unconfirmed", inW1, 60)];
    await store.refreshUncertain(HOST);
    expect(await store.sendAsNew(HOST, id(60))).toEqual({ ok: false, reason: "not-outcome-unknown" });
    // Dismissed: the original text goes with it.
    listed.sends = [];
    await store.dismiss(HOST, id(60));
    listed.sends = [send("outcome-unknown", inW1, 60)];
    await store.refreshUncertain(HOST);
    expect(store.cards(HOST, inW1)[0]!.actions).toEqual(["dismiss"]);
  });
});
