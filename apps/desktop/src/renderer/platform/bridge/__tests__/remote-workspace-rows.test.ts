import { expect, it, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteHostView, RemoteWorkspaceView } from "../remote-host-bridge";
import { RemoteWorkspaceRows } from "../remote-workspace-rows";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WS = [1, 2, 3].map(n => `${n}2222222-2222-4222-8222-222222222222`);
const CHAT = "44444444-4444-4444-8444-444444444444";
const host = (change: Partial<RemoteHostView> = {}): RemoteHostView => ({
  hostId: HOST, name: "studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
  grant: { repositories: { web: ["read"] } }, pairing: "first", ...change,
});
const workspace = (n: number, repositoryId = "web"): RemoteWorkspaceView => ({
  key: remoteWorkspaceKey({ hostId: HOST, workspaceId: WS[n]! }), hostId: HOST, workspaceId: WS[n]!, branch: `zeros/${n}`, title: `Work ${n}`, status: "ready",
  repository: { repositoryId, name: repositoryId },
});
const savedChat = (n: number, change: object = {}) => ({
  hostId: HOST, workspaceId: WS[n], chatId: CHAT, savedAt: 90, organizationId: null, github: "acme/web",
  workspace: { title: `Saved ${n}`, branch: `zeros/${n}`, repository: { repositoryId: "web", name: "web" } },
  chat: { title: "First", agentId: "codex", updatedAt: 50 }, ...change,
});

function setup(options: { hosts?: RemoteHostView[]; saved?: object[] } = {}) {
  const state = { hosts: options.hosts ?? [host()], listed: [workspace(0), workspace(1)], saved: options.saved ?? [], now: 100 };
  const access = { owner: { accountId: "me", name: "Arun" }, visibility: "private" as const };
  state.listed[1] = { ...state.listed[1]!, access };
  const list = vi.fn(async (_hostId: string) => state.listed), github = vi.fn(async (_row: RemoteWorkspaceView): Promise<string | null> => "acme/web");
  const rows = new RemoteWorkspaceRows({
    hosts: () => state.hosts, connected: () => !!state.hosts[0]?.connected && !state.hosts[0].expired, list, github,
    updatedAt: (_host, id) => WS.indexOf(id) + 1, saved: async () => ({ chats: state.saved }), now: () => state.now,
  });
  const titles = () => rows.view().map(row => row.title);
  const hosts = (change: Partial<RemoteHostView>) => {
    state.hosts = [host(change)];
    rows.hostsChanged([HOST]);
  };
  return { state, rows, list, github, titles, hosts };
}

it("reads each computer once for everyone who looks, and keeps its workspaces when it goes off", async () => {
  const { rows, list, github, titles, hosts } = setup();
  expect(list).not.toHaveBeenCalled();
  rows.subscribe(() => {});
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toEqual(["Work 1", "Work 0"]));
  expect(list).toHaveBeenCalledOnce();
  expect(github).toHaveBeenCalledOnce();
  expect(rows.view()[0]).toMatchObject({ pairing: "first", github: "acme/web", updatedAt: 2, seenAt: 100, saved: [], access: { visibility: "private" } });
  expect(rows.view()).toBe(rows.view());
  hosts({ connected: false });
  expect(titles()).toEqual(["Work 1", "Work 0"]);
  hosts({ connected: false, pairing: "second" });
  expect(titles()).toEqual([]);
});

it("lists after a restart what this device keeps, until the computer says what there is", async () => {
  const { rows, state, titles, hosts } = setup({ hosts: [host({ connected: false })], saved: [savedChat(0), savedChat(2, { chat: { title: null, agentId: null, updatedAt: 70 } })] });
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toEqual(["Saved 2", "Saved 0"]));
  expect(rows.view()[1]).toMatchObject({ organizationId: null, updatedAt: 50, seenAt: 90, saved: [{ chatId: CHAT, title: "First", agentId: "codex" }] });
  hosts({ connected: true });
  await vi.waitFor(() => expect(titles()).toEqual(["Work 1", "Work 0"]));
  expect(rows.view()[1]!.saved).toHaveLength(1);
  state.saved = [];
  await rows.refreshSaved();
  expect(rows.view()[1]!.saved).toEqual([]);
});

it("shows nothing of a computer past its limit, and all of it again once it answers", async () => {
  const { rows, titles, hosts } = setup({ saved: [savedChat(0)] });
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toHaveLength(2));
  hosts({ connected: false, expired: true });
  expect(titles()).toEqual([]);
  hosts({ connected: true });
  await vi.waitFor(() => expect(titles()).toHaveLength(2));
});

it("drops a removed workspace at once, and a list that arrives after the connection ended", async () => {
  const { rows, state, list, titles, hosts } = setup();
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toHaveLength(2));
  let answer!: (rows: RemoteWorkspaceView[]) => void;
  list.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  rows.access(HOST, [WS[1]!]);
  expect(titles()).toEqual(["Work 0"]);
  await vi.waitFor(() => expect(answer).toBeDefined());
  hosts({ connected: false });
  answer(state.listed);
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(titles()).toEqual(["Work 0"]);
});

it("moves a workspace up when someone works there, and reads the list again for one it doesn't know", async () => {
  const { rows, state, list, titles } = setup();
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toEqual(["Work 1", "Work 0"]));
  rows.worked(HOST, WS[0]!);
  expect(titles()).toEqual(["Work 0", "Work 1"]);
  expect(list).toHaveBeenCalledOnce();
  state.listed = [...state.listed, workspace(2)];
  rows.worked(HOST, WS[2]!);
  await vi.waitFor(() => expect(titles()).toEqual(["Work 0", "Work 2", "Work 1"]));
});
