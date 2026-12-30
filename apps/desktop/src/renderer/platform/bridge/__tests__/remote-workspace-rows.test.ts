import { expect, it, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteArchivedWorkspace } from "@zeros/protocol/remote-archive";
import type { RemoteHostView, RemoteWorkspaceListing, RemoteWorkspaceView } from "../remote-host-bridge";
import { RemoteWorkspaceRows, type RemoteRepositorySource } from "../remote-workspace-rows";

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

const named = (n: number, change: object = {}) =>
  ({ workspaceId: WS[n], name: `Named ${n}`, repository: { repositoryId: "web", name: "web" }, github: "acme/web", updatedAt: 40 + n, ...change });
const namedHost = (workspaces: object[], change: object = {}) => ({ hostId: HOST, organizationId: null, savedAt: 95, workspaces, ...change });

function setup(options: { hosts?: RemoteHostView[]; saved?: object[]; names?: object[] } = {}) {
  const keep = vi.fn(), updatedAt = vi.fn((_host: string, id: string) => WS.indexOf(id) + 1);
  const state = { names: options.names ?? [], hosts: options.hosts ?? [host()], listed: [workspace(0), workspace(1)], saved: options.saved ?? [], now: 100, archived: [] as RemoteArchivedWorkspace[] };
  const access = { owner: { accountId: "me", name: "Arun" }, visibility: "private" as const };
  state.listed[1] = { ...state.listed[1]!, access };
  const list = vi.fn(async (_hostId: string, archived: boolean): Promise<RemoteWorkspaceListing> => ({ workspaces: state.listed, ...(archived && { archived: state.archived }) })), source = vi.fn(async (_row: RemoteWorkspaceView): Promise<RemoteRepositorySource> => ({ github: "acme/web", projectId: null }));
  const offers = vi.fn(async () => ({ operations: new Set(["workspace.rename"]), archiveDetails: false, runsCommands: false }));
  const rows = new RemoteWorkspaceRows({
    hosts: () => state.hosts, connected: () => !!state.hosts[0]?.connected && !state.hosts[0].expired, list, source, offers,
    updatedAt, saved: async () => ({ chats: state.saved }), names: async () => ({ hosts: state.names }), keep, now: () => state.now,
  });
  const titles = () => rows.view().map(row => row.title);
  const hosts = (change: Partial<RemoteHostView>) => {
    state.hosts = [host(change)];
    rows.hostsChanged([HOST]);
  };
  return { state, rows, list, source, offers, titles, hosts, keep, updatedAt };
}

it("reads each computer once for everyone who looks, and keeps its workspaces when it goes off", async () => {
  const { rows, list, source, titles, hosts } = setup();
  expect(list).not.toHaveBeenCalled();
  rows.subscribe(() => {});
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toEqual(["Work 1", "Work 0"]));
  expect(list).toHaveBeenCalledOnce();
  expect(source).toHaveBeenCalledOnce();
  expect(rows.view()[0]).toMatchObject({ pairing: "first", status: "ready", github: "acme/web", updatedAt: 2, seenAt: 100, saved: [], access: { visibility: "private" } });
  expect(rows.view()).toBe(rows.view());
  hosts({ connected: false });
  expect(titles()).toEqual(["Work 1", "Work 0"]);
  hosts({ connected: false, pairing: "second" });
  expect(titles()).toEqual([]);
});

it("keeps what a computer offers although its list didn't come with it", async () => {
  const { rows, list, offers, titles } = setup();
  list.mockRejectedValueOnce(new Error("too slow"));
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(offers).toHaveBeenCalledOnce());
  await rows.refresh(HOST);
  await rows.refresh(HOST);
  expect(titles()).toEqual(["Work 1", "Work 0"]);
  expect(rows.offered(HOST, WS[0]!, "workspace.rename")).toBe("web");
});

it("knows which changes a computer offers, also while it is off, and keeps a new name for the next start", async () => {
  const { rows, state, list, offers, titles, hosts, keep } = setup(), offered = (n: number, operation = "workspace.rename") => rows.offered(HOST, WS[n]!, operation);
  expect(offered(0)).toBeNull();
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(offered(0)).toBe("web"));
  expect([offered(2), offered(0, "chats.rename")]).toEqual([null, null]);
  rows.renamed(HOST, WS[0]!, "Login");
  expect(titles()).toEqual(["Work 1", "Login"]);
  expect(keep.mock.lastCall![1]).toContainEqual(expect.objectContaining({ workspaceId: WS[0], name: "Login" }));
  rows.took(HOST, WS[0]!, { status: "done" });
  expect(rows.view().map(row => row.status)).toEqual(["ready", "done"]);
  expect(keep.mock.lastCall![1]).toContainEqual(expect.objectContaining({ workspaceId: WS[0], name: "Login", status: "done" }));
  // Its list was on the way when the name changed, and is read once more. What it offers was asked on this connection.
  const before = state.listed;
  let older = (_rows: RemoteWorkspaceListing) => {};
  list.mockReturnValueOnce(new Promise(resolve => { older = resolve; }));
  void rows.refresh(HOST);
  rows.renamed(HOST, WS[0]!, "Sign-in");
  state.listed = [{ ...before[0]!, title: "Sign-in" }, before[1]!];
  older({ workspaces: before });
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(titles()).toEqual(["Work 1", "Sign-in"]));
  expect(offers).toHaveBeenCalledOnce();
  state.listed = before;
  hosts({ connected: false });
  expect(offered(0)).toBe("web");
  // It couldn't be asked: what it offered stays. One with an older Zeros offers none of it.
  offers.mockRejectedValueOnce(new Error("gone"));
  hosts({ connected: true });
  await vi.waitFor(() => expect(titles()).toEqual(["Work 1", "Work 0"]));
  expect(offered(0)).toBe("web");
  offers.mockResolvedValue({ operations: new Set(), archiveDetails: false, runsCommands: false });
  state.listed = [workspace(0)];
  hosts({ connected: true });
  await vi.waitFor(() => expect(titles()).toEqual(["Work 0"]));
  expect(offered(0)).toBeNull();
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

it("lists after a restart, before any connection, every workspace a computer named, with what is saved of it", async () => {
  const { rows, titles, hosts, keep } = setup({
    hosts: [host({ connected: false })], names: [namedHost([named(0, { status: "done" }), named(1, { updatedAt: 0 })])], saved: [savedChat(0), savedChat(2)],
  });
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toEqual(["Named 0", "Saved 2", "Named 1"]));
  expect(rows.view()[0]).toMatchObject({ branch: "zeros/0", updatedAt: 50, seenAt: 95, organizationId: null, github: "acme/web", saved: [{ chatId: CHAT }] });
  expect(rows.view()[2]).toMatchObject({ branch: "", updatedAt: 0, saved: [] });
  expect(rows.view()[2]).not.toHaveProperty("access");
  // Where the work stands, as that computer last said. The dashboard would put it under "In progress" otherwise.
  expect(rows.view().map(row => row.status)).toEqual(["done", undefined, undefined]);
  rows.access(HOST, [WS[1]!]);
  expect(titles()).toEqual(["Named 0", "Saved 2"]);
  expect(keep).not.toHaveBeenCalled();
  hosts({ connected: false, pairing: "second" });
});

it("keeps the name each row shows, the 200 newest, when the list was read and when another workspace becomes the newest", async () => {
  const { rows, state, titles, keep } = setup({ names: [namedHost([named(2, { updatedAt: 80 })])] });
  state.listed = [{ ...workspace(0), title: null }, workspace(1), workspace(2)];
  await rows.refreshSaved();
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toEqual(["Work 2", "Work 1", null]));
  expect(keep.mock.calls).toEqual([[HOST, [
    { workspaceId: WS[2], name: "Work 2", repository: { repositoryId: "web", name: "web" }, github: "acme/web", projectId: null, status: "ready", updatedAt: 80 },
    { workspaceId: WS[1], name: "Work 1", repository: { repositoryId: "web", name: "web" }, github: "acme/web", projectId: null, status: "ready", updatedAt: 2 },
    { workspaceId: WS[0], name: "zeros/0", repository: { repositoryId: "web", name: "web" }, github: "acme/web", projectId: null, status: "ready", updatedAt: 1 },
  ]]]);
  rows.worked(HOST, WS[2]!);
  expect(keep).toHaveBeenCalledOnce();
  rows.worked(HOST, WS[0]!);
  expect(keep.mock.calls[1]![1][0]).toMatchObject({ workspaceId: WS[0], updatedAt: 100 });
  state.listed = Array.from({ length: 201 }, (_, n) => ({ ...workspace(0), workspaceId: `w${n}`, key: `k${n}` }));
  await rows.refresh(HOST);
  expect(keep.mock.lastCall![1]).toHaveLength(200);
});

it("shows only the names of a computer past its limit, and all of it again once it answers", async () => {
  const { rows, titles, hosts } = setup({ saved: [savedChat(0)] });
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toHaveLength(2));
  hosts({ connected: false, expired: true });
  expect(titles()).toEqual(["Work 1", "Work 0"]);
  expect(rows.view().every(row => !row.saved.length && !row.access && !row.branch && !row.status)).toBe(true);
  // Nobody confirmed this person there any more.
  hosts({ connected: false, expired: true, unconfirmed: true });
  expect(titles()).toEqual([]);
  hosts({ connected: true });
  await vi.waitFor(() => expect(titles()).toHaveLength(2));
});

it("keeps what it knew of a repository when that can't be read, and says when it knows no project", async () => {
  const { rows, state, source, keep } = setup();
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(keep).toHaveBeenCalledOnce());
  source.mockRejectedValue(new Error("offline"));
  state.listed = [workspace(0), workspace(1, "docs")];
  await rows.refresh(HOST);
  expect(keep.mock.lastCall![1]).toMatchObject([{ github: null, updatedAt: 2 }, { github: "acme/web", projectId: null }]);
  expect(keep.mock.lastCall![1][0]).not.toHaveProperty("projectId");
});

it("drops a removed workspace at once, and a list that arrives after the connection ended", async () => {
  const { rows, state, list, titles, hosts } = setup();
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toHaveLength(2));
  let answer!: (rows: RemoteWorkspaceListing) => void;
  list.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  rows.access(HOST, [WS[1]!]);
  expect(titles()).toEqual(["Work 0"]);
  await vi.waitFor(() => expect(answer).toBeDefined());
  hosts({ connected: false });
  answer({ workspaces: state.listed });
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

it("shows and keeps the first work since the snapshot at its event time, leaving an empty workspace at zero", async () => {
  const { rows, state, updatedAt, keep } = setup();
  updatedAt.mockImplementation((_, id) => id === WS[0] ? 50 : 0);
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(rows.view()).toHaveLength(2));
  state.listed.push(workspace(2));
  rows.worked(HOST, WS[2]!);
  state.now = 150;
  await vi.waitFor(() => expect(rows.view()).toHaveLength(3));
  expect(rows.view().map(row => [row.title, row.updatedAt])).toEqual([["Work 2", 100], ["Work 0", 50], ["Work 1", 0]]);
  expect(keep.mock.lastCall![1][0]).toMatchObject({ workspaceId: WS[2], updatedAt: 100 });
});

it("keeps work that arrives during the first list even when only the next list includes it", async () => {
  const { rows, state, list, updatedAt, keep } = setup();
  updatedAt.mockReturnValue(0);
  let answer!: (listing: RemoteWorkspaceListing) => void;
  list.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  rows.subscribe(() => {});
  rows.worked(HOST, WS[2]!);
  state.now = 150;
  answer({ workspaces: state.listed });
  state.listed = [...state.listed, workspace(2)];
  await vi.waitFor(() => expect(rows.view()[0]).toMatchObject({ workspaceId: WS[2], updatedAt: 100 }));
  expect(keep.mock.lastCall![1][0]).toMatchObject({ workspaceId: WS[2], updatedAt: 100 });
});

it("does not roll back work while the list is waiting for repository details", async () => {
  const { rows, state, source, keep } = setup();
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(rows.view()).toHaveLength(2));
  let answer!: (source: RemoteRepositorySource) => void;
  source.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  const reading = rows.refresh(HOST);
  await vi.waitFor(() => expect(answer).toBeDefined());
  rows.worked(HOST, WS[0]!);
  state.now = 150;
  answer({ github: "acme/web" });
  await reading;
  expect(rows.view()[0]).toMatchObject({ workspaceId: WS[0], updatedAt: 100 });
  expect(keep.mock.lastCall![1][0]).toMatchObject({ workspaceId: WS[0], updatedAt: 100 });
});

it.each(["remove", "pair again", "lose access"])("forgets unlisted work after %s", async change => {
  const { rows, state, list, updatedAt, hosts } = setup();
  updatedAt.mockReturnValue(0);
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(rows.view()).toHaveLength(2));
  let answer!: (listing: RemoteWorkspaceListing) => void;
  list.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  rows.worked(HOST, WS[2]!);
  if (change === "remove") {
    state.hosts = [];
    rows.hostsChanged([HOST]);
  }
  state.listed.push(workspace(2));
  if (change === "lose access") rows.access(HOST, [WS[2]!]);
  else hosts({ pairing: change === "remove" ? "first" : "second" });
  answer({ workspaces: state.listed });
  await vi.waitFor(() => expect(rows.view()).toHaveLength(3));
  expect(rows.view().find(row => row.workspaceId === WS[2])?.updatedAt).toBe(0);
});

it("lists the workspaces of a computer set up on this Mac where those of the others stand", async () => {
  const { rows, titles, list } = setup({ hosts: [host({ carrier: "local" })] });
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toEqual(["Work 1", "Work 0"]));
  expect(list).toHaveBeenCalledExactlyOnceWith(HOST, false);
});

const gone = (n: number, change: Partial<RemoteArchivedWorkspace> = {}): RemoteArchivedWorkspace =>
  ({ workspaceId: WS[n]!, branch: `zeros/${n}`, title: `Work ${n}`, repository: { repositoryId: "web", name: "web" }, archivedAt: 60 + n, mayRestore: true, ...change });
const archiving = (setupOf: ReturnType<typeof setup>) => {
  setupOf.offers.mockResolvedValue({ operations: new Set(["workspace.archive", "workspace.restore"]), archiveDetails: true, runsCommands: false });
  setupOf.state.listed = setupOf.state.listed.map(row => ({ ...row, mayArchive: true }));
  return setupOf;
};

it("shows a computer's workspaces first, and asks for the archived ones once it is known to have them", async () => {
  const s = archiving(setup()), { rows, list, state, titles } = s;
  state.archived = [gone(2), gone(0, { workspaceId: WS[2]!.replace("3", "4"), mayRestore: false })];
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toEqual(["Work 1", "Work 0"]));
  await vi.waitFor(() => expect(rows.archived()).toEqual([expect.objectContaining({ workspaceId: WS[2], title: "Work 2", archivedAt: 62, github: "acme/web", pairing: "first", organizationId: undefined })]));
  expect(list.mock.calls).toEqual([[HOST, false], [HOST, true]]);
  expect(rows.archived()).toBe(rows.archived());
  await rows.refresh(HOST);
  expect(list).toHaveBeenLastCalledWith(HOST, true);
  expect(["workspace.archive", "workspace.restore"].map(operation => WS.map(id => rows.offered(HOST, id, operation)))).toEqual([["web", "web", null], [null, null, "web"]]);

  // An older computer isn't asked for what it doesn't know.
  const older = setup();
  older.rows.subscribe(() => {});
  await vi.waitFor(() => expect(older.titles()).toHaveLength(2));
  await older.rows.refresh(HOST);
  expect(older.list.mock.calls).toEqual([[HOST, false], [HOST, false]]);
  expect(older.rows.archived()).toEqual([]);
});

it("moves a workspace among the archived ones and back, whatever an older list still says", async () => {
  const { rows, state, list, titles, keep } = archiving(setup()), away = () => rows.archived().map(row => row.title);
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(rows.offered(HOST, WS[0]!, "workspace.archive")).toBe("web"));
  let answer!: (rows: RemoteWorkspaceListing) => void;
  const left = rows.leaving(HOST, WS[0]!);
  // The computer says that it is gone before it answers.
  list.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  const before = { workspaces: state.listed, archived: [] };
  rows.access(HOST, [WS[0]!]);
  expect(titles()).toEqual(["Work 1"]);
  state.listed = [state.listed[1]!];
  state.archived = [gone(0)];
  left(70);
  expect([titles(), away()]).toEqual([["Work 1"], ["Work 0"]]);
  expect(keep.mock.lastCall![1]).toEqual([expect.objectContaining({ workspaceId: WS[1] }), expect.objectContaining({ workspaceId: WS[0], archivedAt: 70 })]);
  const shown: string[][] = [];
  rows.subscribe(() => { shown.push(titles().filter((title): title is string => !!title)); });
  answer(before);
  await vi.waitFor(() => expect(rows.archived()[0]?.archivedAt).toBe(60));
  expect(shown.flat()).not.toContain("Work 0");
  expect(titles()).toEqual(["Work 1"]);

  state.now = 200;
  state.listed = [workspace(0), ...state.listed];
  state.archived = [];
  rows.restored(HOST, WS[0]!, "zeros/new");
  expect([titles(), away(), rows.view()[0]!.branch]).toEqual([["Work 0", "Work 1"], [], "zeros/new"]);
  expect(rows.offered(HOST, WS[0]!, "workspace.archive")).toBe("web");
});

it("shows a workspace as archived from the click on, and where it was once its computer didn't archive it", async () => {
  const { rows, state, list, titles, keep, hosts } = archiving(setup()), away = () => rows.archived().map(row => [row.title, row.archivedAt]);
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(rows.offered(HOST, WS[0]!, "workspace.archive")).toBe("web"));
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  const kept = keep.mock.calls.length;
  state.now = 150;
  let left = rows.leaving(HOST, WS[0]!);
  expect([titles(), away()]).toEqual([["Work 1"], [["Work 0", 150]]]);
  // A list from meanwhile still has it. Nothing is kept on this device before the computer said so.
  await rows.refresh(HOST);
  expect([titles(), away(), keep.mock.calls.slice(kept).flatMap(([, named]) => named).filter(({ archivedAt }) => archivedAt !== undefined)]).toEqual([["Work 1"], [["Work 0", 150]], []]);
  left(null);
  expect([titles().sort(), away()]).toEqual([["Work 0", "Work 1"], []]);

  left = rows.leaving(HOST, WS[0]!);
  hosts({ pairing: "second" });
  expect(away()).toEqual([]);
  left(200);
  expect(away()).toEqual([]);
  expect(() => rows.leaving(HOST, "not-listed")(1)).not.toThrow();
});

it("still names the archived ones after a restart with the computer off, and never as if they were there", async () => {
  const { rows, titles } = setup({ hosts: [host({ connected: false })], names: [namedHost([named(0), named(1, { archivedAt: 80 }), named(2, { archivedAt: 90 })])], saved: [savedChat(1)] });
  rows.subscribe(() => {});
  await vi.waitFor(() => expect(titles()).toEqual(["Named 0"]));
  expect(rows.archived().map(({ title, archivedAt, github, organizationId }) => ({ title, archivedAt, github, organizationId }))).toEqual([
    { title: "Named 2", archivedAt: 90, github: "acme/web", organizationId: null }, { title: "Named 1", archivedAt: 80, github: "acme/web", organizationId: null }]);
  expect(rows.offered(HOST, WS[1]!, "workspace.restore")).toBeNull();
});
