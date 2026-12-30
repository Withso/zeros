import { expect, it, vi } from "vitest";
import { RemoteAgentsListResultSchema, type RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RemoteAgentLists } from "../remote-agent-lists";
import { onRemoteRouterChange } from "../remote-router";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../remote-host-bridge";
import { REMOTE_MENUS_KEY, RemoteMenus } from "../remote-menus";

const list = (name = "Opus"): RemoteAgentsList => RemoteAgentsListResultSchema.parse({ checkedAt: 1, agents: [{ provider: "claude", installed: null, runtime: null, signIn: "signed-in", allowed: true, unavailable: [], models: [{ id: "opus", name }] }] });
const plan = { modeId: "plan", modelId: null } as const;
function disk(text: string | null = null) {
  const at = { text };
  return { at, getItem: () => at.text, setItem: vi.fn((_key: string, value: string) => { at.text = value; }) };
}

it("has at the next start what a computer answered last, and only for that pairing", () => {
  const storage = disk(), menus = new RemoteMenus(storage);
  menus.keepAgents("pairing-a", list());
  menus.keepChoice("pairing-a", "chat-1", plan);
  expect(storage.setItem.mock.calls.every(([key]) => key === REMOTE_MENUS_KEY)).toBe(true);
  const next = new RemoteMenus(storage);
  expect([next.agents("pairing-a"), next.choice("pairing-a", "chat-1"), next.choice("pairing-a", "chat-2")]).toEqual([list(), plan, undefined]);
  // The same computer added anew, or by another account.
  expect([next.agents("pairing-b"), next.choice("pairing-b", "chat-1")]).toEqual([undefined, undefined]);
  // Nothing to write where nothing moved.
  storage.setItem.mockClear();
  next.keepAgents("pairing-a", list());
  next.keepChoice("pairing-a", "chat-1", { ...plan });
  expect(storage.setItem).not.toHaveBeenCalled();
  next.keepChoice("pairing-a", "chat-1", undefined);
  expect(new RemoteMenus(storage).choice("pairing-a", "chat-1")).toBeUndefined();
});

it("remembers which computers take files, and forgets it when one no longer does", () => {
  const storage = disk(), menus = new RemoteMenus(storage);
  expect(menus.files("a")).toBe(false);
  menus.keepFiles("a", true);
  menus.keepAgents("a", list());
  expect([new RemoteMenus(storage).files("a"), new RemoteMenus(storage).files("b")]).toEqual([true, false]);
  storage.setItem.mockClear();
  menus.keepFiles("a", true);
  menus.keepFiles("b", false);
  expect(storage.setItem).not.toHaveBeenCalled();
  menus.keepFiles("a", false);
  expect(new RemoteMenus(storage).files("a")).toBe(false);
});

it("takes no effort from a list that an earlier app saved: its computer named them, and may take none", () => {
  const rows = list().agents, efforts = { ...list(), agents: rows.map(row => ({ ...row, models: [{ id: "opus", name: "Opus", efforts: ["low", "high"] }] })) };
  const before = new RemoteMenus(disk(JSON.stringify({ a: { agents: efforts, choices: [["chat", plan]] } })));
  expect([before.agents("a"), before.choice("a", "chat")]).toEqual([list(), plan]);
  const storage = disk(), now = new RemoteMenus(storage), opus = { ...plan, modelId: "opus", effort: "high", speed: "fast" } as const;
  now.keepAgents("a", efforts);
  now.keepChoice("a", "chat", opus);
  const next = new RemoteMenus(storage);
  expect([next.agents("a"), next.choice("a", "chat")]).toEqual([efforts, opus]);
});

it("keeps nothing of a pairing that ended", () => {
  const storage = disk(), menus = new RemoteMenus(storage);
  for (const pairing of ["a", "b"]) { menus.keepAgents(pairing, list(pairing)); menus.keepChoice(pairing, "chat", plan); }
  menus.retain(["b"]);
  expect(menus.agents("a")).toBeUndefined();
  expect(storage.at.text).not.toContain('"a"');
  expect(new RemoteMenus(storage).agents("b")).toEqual(list("b"));
});

it("stays small, and the pairings and chats used last stay", () => {
  const storage = disk(), menus = new RemoteMenus(storage);
  for (let n = 0; n < 20; n++) menus.keepAgents(`p${n}`, list());
  menus.keepAgents("p4", list("newer"));
  menus.keepAgents("p20", list());
  expect(["p0", "p4", "p5", "p20"].map(pairing => !!new RemoteMenus(storage).agents(pairing))).toEqual([false, true, false, true]);
  for (let n = 0; n < 250; n++) menus.keepChoice("p20", `chat-${n}`, plan);
  const next = new RemoteMenus(storage);
  expect([next.choice("p20", "chat-49"), next.choice("p20", "chat-50")]).toEqual([undefined, plan]);
});

it.each(["{", "[]", '{"a":{"agents":{"agents":"x"},"choices":[["chat",{"modeId":5}],"x"]}}', '{"a":null}'])("starts empty from what it can't read: %s", text => {
  const menus = new RemoteMenus(disk(text));
  expect([menus.agents("a"), menus.choice("a", "chat")]).toEqual([undefined, undefined]);
});

it("works without a place to save, and when saving fails", () => {
  for (const storage of [undefined, { getItem: () => null, setItem: () => { throw new Error("full"); } }]) {
    const menus = new RemoteMenus(storage);
    menus.keepAgents("a", list());
    expect(menus.agents("a")).toEqual(list());
  }
});

it("shows the last list from the first moment, and reads a new one once its computer is connected", async () => {
  let connected = false;
  const read = vi.fn(async () => list("new")), keep = vi.fn();
  const lists = new RemoteAgentLists({ connected: () => connected, read, last: () => list("old"), keep });
  expect(lists.view("a")).toEqual(list("old"));
  expect(lists.view("a")).toBe(lists.view("a"));
  lists.subscribe("a", () => {});
  expect([read.mock.calls.length, lists.answered("a")]).toEqual([0, false]);
  connected = true;
  lists.changed("a");
  await vi.waitFor(() => expect(lists.view("a")).toEqual(list("new")));
  expect(keep).toHaveBeenCalledExactlyOnceWith("a", list("new"));
  expect(lists.answered("a")).toBe(true);
  // Already connected when somebody looks.
  const second = new RemoteAgentLists({ connected: () => true, read, last: () => list("old"), keep });
  second.subscribe("a", () => {});
  await vi.waitFor(() => expect(second.view("a")).toEqual(list("new")));
});

it("gives a chat its menus while its computer connects, and keeps none once the access to it has ended", async () => {
  const storage = disk(), hostId = "11111111-1111-4111-8111-111111111111", chat = remoteScopedId({ hostId, workspaceId: "33333333-3333-4333-8333-333333333333" }, "22222222-2222-4222-8222-222222222222");
  const before = new RemoteMenus(storage);
  before.keepAgents("pairing", list());
  before.keepChoice("pairing", "22222222-2222-4222-8222-222222222222", plan);
  const host = (change: Partial<RemoteHostView> = {}): RemoteHostView => ({ hostId, name: "Studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: false,
    state: null, grant: { repositories: { web: ["read", "run-agent"] } }, pairing: "pairing", reconnects: true, ...change });
  const start = () => new RemoteHostBridge({ active: () => true, menus: new RemoteMenus(storage), commands: { prompts: async () => ({ ok: false }) } as unknown as RemoteHostCommands });
  const seen = (bridge: RemoteHostBridge) => [bridge.agentLists.view(hostId), bridge.queues.choice(chat)];

  const bridge = start(), told = vi.fn();
  bridge.agentLists.subscribe(hostId, told);
  expect(seen(bridge)).toEqual([undefined, undefined]);
  bridge.apply({ kind: "hosts", enabled: true, hosts: [host()] });
  expect(seen(bridge)).toEqual([list(), plan]);
  expect(told).toHaveBeenCalledOnce();
  // The feature or the account is only being checked again.
  bridge.apply({ kind: "hosts", enabled: false, hosts: [] });
  expect(storage.at.text).toContain("pairing");
  for (const ended of [{ noAccess: true }, { takenOff: true }, { state: "access-revoked" }, { pairing: "anew" }] as const) {
    new RemoteMenus(storage).keepAgents("pairing", list());
    const next = start();
    next.apply({ kind: "hosts", enabled: true, hosts: [host(ended)] });
    expect(storage.at.text).toBe("{}");
    expect(seen(start())).toEqual([undefined, undefined]);
  }
});

it("knows from a computer's own list whether it takes files, also at the next start before it is connected", async () => {
  const storage = disk(), hostId = "11111111-1111-4111-8111-111111111111", offers = { list: ["agents.list", "chats.attach"], ok: true, reason: "failed" };
  const host = (connected: boolean): RemoteHostView => ({ hostId, name: "Studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected,
    state: null, grant: { repositories: { web: ["read", "run-agent"] } }, pairing: "pairing", reconnects: true });
  const start = (connected: boolean) => {
    const bridge = new RemoteHostBridge({ active: () => true, menus: new RemoteMenus(storage), commands: {
      operations: async () => offers.ok ? { ok: true, result: { operations: offers.list.map(operation => ({ operation, revision: 1, state: "available" })) } } : { ok: false, reason: offers.reason },
      pending: async () => ({ ok: false }),
    } as unknown as RemoteHostCommands });
    bridge.apply({ kind: "hosts", enabled: true, hosts: [host(connected)] });
    return bridge;
  };
  expect(start(false).takesFiles(hostId)).toBe(false);
  const bridge = start(true);
  // Without an answer it hasn't said no.
  offers.ok = false;
  await expect(bridge.readTakesFiles(hostId)).rejects.toThrow();
  offers.ok = true;
  expect(await bridge.readTakesFiles(hostId)).toBe(true);
  expect([bridge.takesFiles(hostId), start(false).takesFiles(hostId), bridge.takesFiles("another")]).toEqual([true, true, false]);
  offers.ok = false;
  await expect(bridge.readTakesFiles(hostId)).rejects.toThrow();
  expect(bridge.takesFiles(hostId)).toBe(true);
  // One that keeps no such list has answered.
  offers.reason = "not-available";
  expect(await bridge.readTakesFiles(hostId)).toBe(true);
  Object.assign(offers, { ok: true, list: ["agents.list"] });
  expect(await bridge.readTakesFiles(hostId)).toBe(false);
  expect([bridge.takesFiles(hostId), start(false).takesFiles(hostId)]).toEqual([false, false]);
});

it("hears with each connection whether that computer opens its pages here, and knows it before the next one", async () => {
  const storage = disk(), hostId = "11111111-1111-4111-8111-111111111111", folder = remoteWorkspaceKey({ hostId, workspaceId: "22222222-2222-4222-8222-222222222222" });
  const offers = { list: ["agents.list", "previews.open"] }, told = vi.fn(), bridges: RemoteHostBridge[] = [];
  const host = (connected: boolean, pairing = "pairing"): RemoteHostView => ({ hostId, name: "Studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected,
    state: null, grant: { repositories: { web: ["read", "run-agent"] } }, pairing, reconnects: true });
  const start = (view: RemoteHostView) => {
    const bridge = new RemoteHostBridge({ active: () => true, menus: new RemoteMenus(storage), commands: {
      operations: async () => ({ ok: true, result: { operations: offers.list.map(operation => ({ operation, revision: 1, state: "available" })) } }), pending: async () => ({ ok: false }), read: async () => ({ ok: false }), history: async () => ({ ok: false }),
    } as unknown as RemoteHostCommands });
    bridges.push(bridge);
    // As the sidebar does all the time.
    bridge.rows.subscribe(() => {});
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view] });
    return bridge;
  };
  // An earlier Zeros there says nothing of it, and without a connection nobody does.
  expect(start(host(false)).opensPages(folder)).toBe(false);
  const bridge = start(host(true)), stop = onRemoteRouterChange(told);
  told.mockClear();
  await vi.waitFor(() => expect(bridge.opensPages(folder)).toBe(true));
  expect(told).toHaveBeenCalled();
  stop();
  expect([bridge.opensPages(`${folder}/src`), bridge.opensPages("/Users/dev/app"), bridge.opensPages("remote://broken")]).toEqual([true, false, false]);
  expect([start(host(false)).opensPages(folder), start(host(false, "anew")).opensPages(folder)]).toEqual([true, false]);
  offers.list = ["agents.list"];
  const older = start(host(true));
  await vi.waitFor(() => expect(older.opensPages(folder)).toBe(false));
  for (const each of bridges) each.close();
});
