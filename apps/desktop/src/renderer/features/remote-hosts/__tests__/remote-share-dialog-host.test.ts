// @vitest-environment jsdom
// The share dialog and new names over the window's own bridge, main's service and controller, and a host with its own store and directory.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { REMOTE_OPERATION_CATALOG_READ } from "@zeros/protocol/remote-operation-catalog";
import type { RemoteWorkspaceAccess } from "@zeros/protocol/remote-authority";
import type { RemoteDirectory } from "@zeros/protocol/remote-directory";
import { remoteScopedId, remoteWorkspaceKey, type RemoteCapability } from "@zeros/protocol/remote-host";

const zeros = vi.hoisted(() => ({ listMachines: vi.fn(), listMembers: vi.fn() }));
const toasts = vi.hoisted(() => vi.fn());
vi.mock("../../../shared/ui/primitives/elements", async load => {
  const real = await load<typeof import("../../../shared/ui/primitives/elements")>();
  return { ...real, toast: Object.assign(() => {}, real.toast, { error: toasts }) };
});
const account = vi.hoisted(() => ({ generation: 0 }));
// Each test signs in anew, so none sees the lists another one read.
vi.mock("../../team/team-store", async original => ({ ...await original<object>(), getOrganizationStoreGeneration: () => account.generation }));
vi.mock("../../team/control-plane", async original => ({
  ...await original<object>(), CONTROL_PLANE_URL: "https://zeros.example.invalid", controlPlane: zeros,
}));

import { askDirectoryAt } from "../../../../engine/host/directory-requests";
import { HostDirectory } from "../../../../engine/host/host-directory";
import { HostRepositories } from "../../../../engine/host/repositories";
import { HOST, repoDestination, startHarness, tempDir, uuid, workspaceDestination } from "../../../../engine/transport/__tests__/remote-host-fixtures";
import { RemoteShareDialog } from "../remote-share-dialog";
import { useRemoteChange } from "../../../state/use-remote-change";
import { RemoteHostBridge, type RemoteHostsMessage } from "../../../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";
import { RemoteNotices } from "../../../../../electron/remote-hosts/notices";
import { RemoteHostsService, type RemoteHostsCaller } from "../../../../../electron/remote-hosts/service";
import { pairWithHarness, socketCarrier, testController, type CarrierScript } from "../../../../../electron/remote-hosts/__tests__/controller-fixtures";
import { enroll, permissions, result } from "../../../../../electron/remote-hosts/__tests__/shared-host-cases";

const WINDOW: RemoteHostsCaller = { contents: 1, document: 0, appWindow: true };
const ARUN = uuid(34), PRIYA = uuid(35), ALEX = uuid(36), OTHER_ALEX = uuid(37), ORGANIZATION = uuid(77);
const CHANGED = "Who can see this workspace changed. Check it, then try again.";
type Member = RemoteDirectory["members"][number];

beforeEach(() => {
  toasts.mockReset();
  vi.resetAllMocks();
  account.generation += 1;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  zeros.listMachines.mockResolvedValue([{ hostId: HOST, organizationId: ORGANIZATION }]);
  zeros.listMembers.mockResolvedValue({ members: [[PRIYA, "priya"], [ALEX, "alex"], [OTHER_ALEX, "alex.kim"]].map(([id, name]) => ({ id, email: `${name}@example.invalid` })) });
});

/** Arun's laptop and desktop, and Priya's laptop, each paired with one computer. */
async function computer() {
  const dir = tempDir(), repo = tempDir();
  onTestFinished(() => { for (const path of [dir, repo]) rmSync(path, { recursive: true, force: true }); });
  execFileSync("git", ["init", "-q", repo]);
  let plane!: Awaited<ReturnType<typeof enroll>>, directory!: HostDirectory;
  const h = await startHarness(dir, { device: {}, sharedTurns: true, directory: async deps => {
    new HostRepositories(deps.db, { profileRoot: dir, desktopRoots: [] }).approve("web", repo);
    plane = await enroll(deps.db, { ...deps.identity, hostKey: deps.signer.publicKey }, []);
    return directory = HostDirectory.open(deps)!;
  } });
  onTestFinished(async () => { await h.transport.stop(); h.pairings?.close(); h.db.close(); });
  const titles = new Map<string, string>(), statuses = new Map<string, string>(), getWorkspace = h.port.getWorkspace.bind(h.port);
  Object.assign(h.port, {
    getWorkspace: async (native: string) => { const row = await getWorkspace(native); return row && { ...row, title: titles.get(native) ?? null, status: statuses.get(native) ?? row.status }; },
    setWorkspaceStatus: (native: string, status: string) => !!statuses.set(native, status),
    renameWorkspace: (native: string, title: string) => !!titles.set(native, title),
    renameChat: (native: string, chatId: string, title: string) => { const chat = h.port.chats.get(chatId); return chat?.native === native && !!Object.assign(chat, { title }); },
  });

  const members = new Map<string, Member>();
  const person = (accountId: string, name: string): Member => ({
    accountId, name, role: "member", trusted: true, fullTerminal: false, git: null, devices: [],
    projects: [{ projectId: plane.facts.projects[0]!.projectId, revision: 1, capabilities: permissions, otherWorkspaces: true, workspaceLimit: null }],
  });
  for (const [accountId, name] of [[ARUN, "Arun"], [PRIYA, "Priya Nair"], [ALEX, "Alex"], [OTHER_ALEX, "Alex"]] as const) members.set(accountId, person(accountId, name));
  const publish = async () => {
    plane.publish({ members: [...members.values()] });
    const question = directory.question();
    expect(directory.take(await askDirectoryAt(plane.origin)(question.signed, AbortSignal.timeout(5_000)), question)).toMatchObject({ ok: true, fresh: true });
    for (const id of h.controllers.activeControllerIds()) h.controllers.accessChanged(id);
  };
  // As `composeHostServices` wires it: everyone whose access moved is told.
  const ended = directory.onChange;
  directory.onChange = changed => { ended(changed); for (const id of changed) h.controllers.accessChanged(id); };
  const leave = (accountId: string) => { members.delete(accountId); return publish(); };
  const rights = (accountId: string, capabilities: RemoteCapability[]) => {
    const member = members.get(accountId)!;
    members.set(accountId, { ...member, projects: member.projects.map(row => ({ ...row, revision: row.revision + 1, capabilities })) });
    return publish();
  };

  /** The host's own operation: no window asks for it yet. */
  const giveAway = (workspaceId: string, toAccountId: string) => expect(directory.reassign(h.controllers.activeControllerIds().find(id => directory.member(id, "web")?.accountId === ARUN)!, h.bindings.get(workspaceId)!, {
    toAccountId, expectedOwnerAccountId: ARUN, expectedOwnerRevision: 1,
  })).toBeNull();

  const device = async (accountId: string, throughZeros = false) => {
    const script: CarrierScript = {}, c = await testController(socketCarrier(() => h.socketPath, { dropNext: false }, script), { now: () => h.clock.now, account: accountId });
    const paired = await (throughZeros ? pairWithHarness(h, c, {}, undefined, undefined, plane.facts.machine.machineId) : pairWithHarness(h, c, { web: permissions }));
    const member = members.get(accountId)!;
    members.set(accountId, { ...member, devices: [...member.devices, paired.controllerKey] });
    await publish();
    let apply = (_event: RemoteHostsMessage) => {};
    const identity = { account: accountId, session: "session-1" };
    const service = new RemoteHostsService({
      notices: new RemoteNotices({ show() {}, close() {} }, () => h.clock.now), controller: account => account === accountId ? c.controller : null,
      authorizer: { entitled: () => true }, identity: () => identity, emit: (_window, event) => apply(event as RemoteHostsMessage), now: () => h.clock.now,
    });
    service.setEnabled(WINDOW, true);
    expect(await service.connect(WINDOW, HOST)).toEqual({ ok: true });
    const unused = async () => { throw new Error("Unexpected window command"); };
    const bridge = new RemoteHostBridge({ active: () => true, now: () => h.clock.now, commands: {
      list: async () => service.hosts(WINDOW), connect: unused, disconnect: async hostId => service.disconnect(WINDOW, hostId),
      open: (...args) => service.openWorkspace(WINDOW, ...args), operations: hostId => service.read(WINDOW, hostId, REMOTE_OPERATION_CATALOG_READ, undefined, {}),
      read: (...args) => service.read(WINDOW, ...args), operate: (...args) => service.operate(WINDOW, ...args),
      answer: unused, handout: unused, pending: unused, resync: unused, prompts: unused, files: unused, history: unused, uncertain: unused, checkStatus: unused, retry: unused, dismiss: unused,
    } });
    onTestFinished(() => bridge.close());
    apply = event => bridge.apply(event);
    await bridge.refresh();
    const sees = async () => result<{ workspaces: { workspaceId: string }[] }>(await service.read(WINDOW, HOST, "workspace.list", undefined, {})).workspaces.map(row => row.workspaceId);
    return {
      bridge, script, sees,
      change: (operation: string, workspaceId: string, params: Record<string, unknown>) => service.operate(WINDOW, HOST, operation, workspaceDestination(workspaceId), params),
      create: async () => result<{ workspaceId: string }>(await service.operate(WINDOW, HOST, "workspace.create", repoDestination("web"), {})).workspaceId,
      access: async (workspaceId: string) => result<RemoteWorkspaceAccess>(await service.read(WINDOW, HOST, "workspace.access", workspaceDestination(workspaceId), {})),
    };
  };
  const laptop = await device(ARUN), desktop = await device(ARUN), priya = await device(PRIYA);
  const workspaceId = await laptop.create();
  expect(await desktop.sees()).toEqual([workspaceId]);
  return { laptop, desktop, priya, workspaceId, leave, giveAway, device, rights, told: () => h.transport.workspaceChanged(workspaceId) };
}
type Computer = Awaited<ReturnType<typeof computer>>;
type Device = Computer["laptop"];

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;
const said = () => toasts.mock.lastCall?.[0];
const alert = () => dialog().querySelector("[role=alert]")?.textContent;
const option = (value: string) => dialog().querySelector<HTMLElement>(`[role=radio][value=${value}]`)!;
const person = (text: string) => [...dialog().querySelectorAll<HTMLInputElement>("input[type=checkbox]")].find(box => box.closest("label")!.textContent!.includes(text));
const button = (text: string) => [...dialog().querySelectorAll("button")].find(element => element.textContent === text)!;
const click = async (element: HTMLElement) => { await act(async () => element.click()); await settle(); };

let close = () => {};
/** From the sidebar, which has listed that computer's workspaces. */
async function open({ bridge, sees }: Device, workspaceId: string) {
  if (bridge.connected(`remote://${HOST}/${workspaceId}`)) expect(await sees()).toContain(workspaceId);
  setRemoteRouter(bridge);
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent), onClose = vi.fn();
  close = () => { act(() => root.unmount()); parent.remove(); close = () => {}; };
  onTestFinished(() => { close(); setRemoteRouter(null); });
  await act(async () => root.render(createElement(RemoteShareDialog, { workspaceKey: `remote://${HOST}/${workspaceId}`, name: "boston", machine: "studio-linux", onClose })));
  await vi.waitFor(async () => { await settle(); expect(dialog().querySelector("[role=radio],[role=alert]")).not.toBeNull(); });
  return onClose;
}
const save = async (done: () => void) => { await click(button("Save")); await vi.waitFor(async () => { await settle(); done(); }); };

it("lets the owner share with the person they chose, who then sees it, and take it back", async () => {
  const { laptop, priya, workspaceId } = await computer();
  expect(await priya.sees()).toEqual([]);
  let closed = await open(laptop, workspaceId);
  expect(option("private").getAttribute("aria-checked")).toBe("true");
  await click(option("shared"));
  await vi.waitFor(async () => { await settle(); expect(person("alex.kim@example.invalid")).toBeDefined(); });
  await click(person("Priya Nair")!);
  await save(() => expect(closed).toHaveBeenCalledOnce());
  expect(await priya.sees()).toEqual([workspaceId]);
  expect((await laptop.access(workspaceId)).sharing).toMatchObject({ visibility: "shared", sharedWith: [{ accountId: PRIYA }] });

  close();
  closed = await open(laptop, workspaceId);
  expect(person("Priya Nair")!.checked).toBe(true);
  await click(option("private"));
  await save(() => expect(closed).toHaveBeenCalledOnce());
  expect(await priya.sees()).toEqual([]);
});

it("refuses what another device of the owner overtook, then saves against what it is now", async () => {
  const { laptop, desktop, priya, workspaceId } = await computer();
  const closed = await open(laptop, workspaceId);
  await click(option("shared"));
  await click(person("Priya Nair")!);
  result(await desktop.change("workspace.share", workspaceId, { visibility: "project", accounts: [], expectedRevision: 1 }));
  await save(() => expect(said()).toBe(CHANGED));
  expect(closed).not.toHaveBeenCalled();
  expect((await laptop.access(workspaceId)).sharing!.visibility).toBe("project");
  await save(() => expect(closed).toHaveBeenCalledOnce());
  expect((await laptop.access(workspaceId)).sharing).toMatchObject({ visibility: "shared", sharedWith: [{ accountId: PRIYA }] });
  expect(await priya.sees()).toEqual([workspaceId]);
});

it("offers someone it is shared with no choice", async () => {
  const { laptop, priya, workspaceId } = await computer();
  result(await laptop.change("workspace.share", workspaceId, { visibility: "project", accounts: [], expectedRevision: 1 }));
  await open(priya, workspaceId);
  expect(alert()).toContain("Only the owner of this workspace can change who sees it.");
  expect(option("private")).toBeNull();
  expect(button("Save").hasAttribute("disabled")).toBe(true);
});

it("closes for someone who gave the workspace away while it was open", async () => {
  const { laptop, desktop, workspaceId, giveAway } = await computer();
  const closed = await open(laptop, workspaceId);
  await click(option("project"));
  result(await desktop.change("workspace.share", workspaceId, { visibility: "project", accounts: [], expectedRevision: 1 }));
  giveAway(workspaceId, PRIYA);
  await save(() => expect(said()).toBe("Only the owner of this workspace can change who sees it."));
  expect(closed).toHaveBeenCalledOnce();
});

it("shares with nobody who left while it was open", async () => {
  const { laptop, workspaceId, leave } = await computer();
  const closed = await open(laptop, workspaceId);
  await click(option("shared"));
  await click(person("Priya Nair")!);
  await leave(PRIYA);
  await save(() => expect(said()).toBe(CHANGED));
  expect(person("Priya Nair")).toBeUndefined();
  expect(button("Save").hasAttribute("disabled")).toBe(true);
  expect(closed).not.toHaveBeenCalled();
  expect((await laptop.access(workspaceId)).sharing).toMatchObject({ visibility: "private", sharedWith: [], revision: 1 });
});

it("says to connect first while the computer is offline, and changes nothing", async () => {
  const { laptop, desktop, workspaceId } = await computer();
  const closed = await open(laptop, workspaceId);
  await click(option("project"));
  await laptop.bridge.disconnect(HOST);
  await save(() => expect(said()).toBe("Connect to that computer first."));
  expect(closed).not.toHaveBeenCalled();
  expect((await desktop.access(workspaceId)).sharing!.visibility).toBe("private");
  close();
  await open(laptop, workspaceId);
  expect(alert()).toContain("Connect to that computer first.");
});

it("never says a change failed when only its answer was lost", async () => {
  const { laptop, desktop, workspaceId } = await computer();
  const closed = await open(laptop, workspaceId);
  await click(option("project"));
  laptop.script.inbound = frame => frame.type === "result" ? "hold" : "pass";
  await click(button("Save"));
  await vi.waitFor(async () => expect((await desktop.access(workspaceId)).sharing!.visibility).toBe("project"));
  await laptop.bridge.disconnect(HOST);
  await vi.waitFor(async () => { await settle(); expect(said()).toBe("No answer came back. The change may have been saved."); });
  expect(closed).not.toHaveBeenCalled();
});

it("lets nobody pick between two of one name while Zeros hasn't said who is who", async () => {
  zeros.listMembers.mockReturnValue(new Promise(() => {}));
  const { laptop, workspaceId } = await computer();
  await open(laptop, workspaceId);
  await click(option("shared"));
  const boxes = [...dialog().querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  expect(boxes.map(box => [box.closest("label")!.textContent, box.disabled])).toEqual([["Alex", true], ["Alex", true], ["Priya Nair", false]]);
});

it("changes a name on that computer for whoever may, and shows it in everybody's window", async () => {
  const { laptop, workspaceId, device, rights, told } = await computer();
  const priya = await device(PRIYA, true);
  result(await laptop.change("workspace.share", workspaceId, { visibility: "shared", accounts: [PRIYA], expectedRevision: 1 }));
  const key = remoteWorkspaceKey({ hostId: HOST, workspaceId }), chatId = uuid(601), chat = remoteScopedId({ hostId: HOST, workspaceId }, chatId);
  result(await laptop.change("chats.upsert", workspaceId, { chat: { chatId, title: "First" } }));
  const title = ({ bridge }: Device) => bridge.rows.view().find(row => row.key === key)?.title;

  const root = createRoot(document.body.appendChild(document.createElement("div")));
  onTestFinished(() => { act(() => root.unmount()); setRemoteRouter(null); });
  const Names = () => createElement("p", null, [useRemoteChange(key, "workspace.rename"), useRemoteChange(chat, "chats.rename"), useRemoteChange("/repo/here", "workspace.rename")].join(" "));
  const may = async (expected: string) => { await vi.waitFor(async () => { await settle(); expect(document.querySelector("p")!.textContent).toBe(expected); }); };
  act(() => root.render(createElement(Names)));
  await may("  ");
  // Signed in only after the window drew it.
  act(() => setRemoteRouter(priya.bridge));
  laptop.bridge.rows.subscribe(() => {});
  await may("yes yes ");

  await laptop.bridge.renameWorkspace(key, "Login");
  expect(title(laptop)).toBe("Login");
  told();
  await vi.waitFor(() => expect(title(priya)).toBe("Login"));
  // Where the work stands goes the same way.
  const status = ({ bridge }: Device) => bridge.rows.view().find(row => row.key === key)?.status;
  expect(priya.bridge.mayChange(key, "workspace.setStatus")).toBe("yes");
  await priya.bridge.setWorkspaceStatus(key, "in-review");
  expect(status(priya)).toBe("in-review");
  told();
  await vi.waitFor(() => expect(status(laptop)).toBe("in-review"));
  await priya.bridge.renameChat(chat, "Second");
  expect((await laptop.bridge.chats(key)).map(row => row.title)).toEqual(["Second"]);
  await expect(priya.bridge.renameChat(remoteScopedId({ hostId: HOST, workspaceId }, uuid(602)), "Nobody's")).rejects.toMatchObject({ reason: "chat-not-in-workspace" });

  await rights(PRIYA, ["read", "run-agent"]);
  await may(" yes ");
  await expect(priya.bridge.renameWorkspace(key, "Mine")).rejects.toMatchObject({ reason: "capability-not-granted" });
  expect(priya.bridge.mayChange(key, "workspace.setStatus")).toBeNull();
  await expect(priya.bridge.setWorkspaceStatus(key, "done")).rejects.toMatchObject({ reason: "capability-not-granted" });
  expect(status(laptop)).toBe("in-review");
  expect(title(priya)).toBe("Login");
  await rights(PRIYA, permissions);
  await may("yes yes ");
  await act(async () => { await priya.bridge.disconnect(HOST); });
  await may("not-connected not-connected ");
});
