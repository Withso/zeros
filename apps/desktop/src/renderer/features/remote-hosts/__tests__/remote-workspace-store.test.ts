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
