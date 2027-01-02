// @vitest-environment jsdom
import { act, createElement, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { RemotePairingClient, type RemotePairingCommands, type RemotePairRequest } from "../../../platform/bridge/remote-host-pairing";
import { toast } from "../../../shared/ui/primitives/elements";
import { dropHost } from "../machine-people-store";
import { MachinesPanel } from "../machines-panel";
import { askedForMachineAgent, requestMachineAddition, requestMachineSettings } from "../settings-navigation";

const state = vi.hoisted(() => ({
  client: null as RemotePairingClient | null,
  machines: [] as { name: string; hostId: string; pairing: string; connected: boolean; reconnects?: true; paused?: true; noAccess?: true; takenOff?: true; endedBy?: "computer" | "account"; organizationId?: string | null; local?: true }[],
  disconnect: vi.fn(), connect: vi.fn(), devices: vi.fn(), listMachines: vi.fn(), generation: 0,
}));
// Each test signs in anew, so none sees the list another one read.
vi.mock("../../team/team-store", async original => ({ ...await original<object>(), getOrganizationStoreGeneration: () => state.generation }));
vi.mock("../../team/control-plane", async original => ({
  ...await original<object>(), CONTROL_PLANE_URL: "https://zeros.example.invalid", controlPlane: { listMachines: state.listMachines },
}));
vi.mock("../../remote-hosts/remote-workspaces-sync", () => ({
  activeRemotePairing: () => state.client, subscribeActiveRemotePairing: () => () => {},
  useRemoteMachines: () => state.machines, remoteMachines: () => state.machines, connectMachine: state.connect, disconnectMachine: state.disconnect,
}));
vi.mock("../../../platform/runtime", async original => ({
  ...await original<typeof import("../../../platform/runtime")>(),
  nativeInvoke: state.devices, nativeListen: async () => () => {},
}));
vi.mock("../../remote-hosts/computers-gate", () => ({ computersActive: () => true, useComputersActive: () => true }));
vi.mock("../machine-agents", () => ({
  MachineAgents: ({ machine, computer, own }: { machine: { pairing: string }; computer: string; own: boolean }) => `Agents of ${computer}, own: ${own}, ${machine.pairing.slice(0, 1)}`,
  MachineAgentStates: ({ machine }: { machine: { name: string } }) => `States of ${machine.name}`,
}));
const approvals = vi.hoisted(() => vi.fn((_shown: { machines: { name: string }[]; onPage?: boolean }) => null));
vi.mock("../kept-approvals", () => ({ KeptApprovals: approvals }));
vi.mock("../machine-people-page", () => ({ MachinePeoplePage: ({ machine }: { machine: { name: string } }) => `People of ${machine.name}` }));
vi.mock("../quit-confirm", () => ({ useQuitConfirmPreference: () => ({}) }));

const id = crypto.randomUUID(), hostId = crypto.randomUUID(), alias = "zeros-" + crypto.randomUUID();
const toBase64 = (data: Uint8Array) => Buffer.from(data).toString("base64url");
const key = () => generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!;
const room = { environment: "staging", roomId: toBase64(crypto.getRandomValues(new Uint8Array(16))) };
const signature = toBase64(crypto.getRandomValues(new Uint8Array(64)));
const invitation = { ...room, version: 4, mode: "pair", hostId, profileId: crypto.randomUUID(), hostKey: key(),
  invitationId: room.roomId, secret: key(), certificate: { ...room, generation: 1, relayKey: key(), notBefore: 0, notAfter: Date.now() + 60_000, signature },
  pass: { roomId: room.roomId, passId: room.roomId, scope: "pairing", exp: Date.now() + 60_000, epoch: 1, signature },
};
const named = { name: "studio-linux", invitation, expiresAt: invitation.pass.exp };
const code = { hostId, code: "7K4PQ2", hostKeyFingerprint: "SHA256:host", controllerKeyFingerprint: "SHA256:device",
  instruction: "Compare", expiresAt: named.expiresAt };
const machine = { name: named.name, hostId, pairing: "a".repeat(32), connected: false };
const pending = { hostId, name: named.name, carrier: "relay", alias, hostKeyFingerprint: "SHA256:host",
  sshKeyFingerprint: null, startedAt: Date.now(), expiresAt: named.expiresAt };
const send = (progress: object) => state.client!.apply({ kind: "pairing", pairingId: id, progress });
let root: ReturnType<typeof createRoot>;
const button = (text: string) => [...document.querySelectorAll("button")].find(b => b.textContent === text)!;
const click = async (text: string) => act(async () => button(text).click());
const dialog = () => document.querySelector('[role="dialog"]:not([data-side-drawer])'), drawer = () => document.querySelector<HTMLElement>("[data-side-drawer]");
const answer = async (text: string) => act(async () => [...dialog()!.querySelectorAll("button")].find(each => each.textContent === text)!.click());
/** Whose drawer was opened, in turn. */
let opened: (string | null)[];
interface PageProps { surfaceActive?: boolean; mode?: "side" | "full" }
/** Settings keeps whose drawer is open, and lends the drawer its place. */
function Page({ surfaceActive = true, mode = "side" }: PageProps) {
  const [openMachine, setOpen] = useState<string | null>(null), [area, setArea] = useState<HTMLElement | null>(null);
  const onOpenMachine = useCallback((next: string | null) => { opened.push(next); setOpen(next); }, []);
  return createElement("div", { ref: setArea }, createElement(MachinesPanel, { surfaceActive, openMachine, onOpenMachine, drawer: area && { area, mode } }));
}
const draw = (props: PageProps = {}) => act(() => root.render(createElement(Page, props)));
const row = (name: string) => [...document.querySelectorAll("bdi")].find(text => text.textContent === name)?.closest("button") ?? null;
const openRow = async (name: string) => act(async () => row(name)?.click());
const press = async (label: string) => act(async () => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
function pairing(saved: object[] = []) {
  const cancel = vi.fn(async () => ({ ok: true }));
  const abandon = vi.fn(async () => ({ ok: true }));
  const forget = vi.fn(async () => ({ ok: true }));
  const answer = vi.fn(async () => { send({ step: "waiting", code }); return { ok: true }; });
  const pair = vi.fn(async (_request: RemotePairRequest) => {
    expect(document.querySelector("textarea")?.value ?? "").toBe("");
    send({ step: "confirm-code", code });
    return { ok: true, pairingId: id };
  });
  const commands = { pair, answer, cancel, abandon, forget, pairings: async () => ({ ok: true, result: { active: [], pending: saved } }) };
  state.client = new RemotePairingClient({ commands: commands as unknown as RemotePairingCommands, active: () => true });
  state.client.enable();
  return commands;
}
function mount(saved: object[] = []) {
  const commands = pairing(saved), parent = document.createElement("div");
  document.body.appendChild(parent);
  root = createRoot(parent);
  draw();
  return commands;
}
async function paste(text: string) {
  const field = document.querySelector("textarea")!;
  await act(async () => {
    field.value = text;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Continue");
  expect(field.value).toBe("");
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.machines = [];
  opened = [];
  state.generation += 1;
  state.listMachines.mockReset().mockResolvedValue([]);
  state.disconnect.mockReset();
  state.devices.mockReset().mockResolvedValue([]);
});
afterEach(() => {
  act(() => root.unmount());
  state.client?.close();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([["alpha", "install.sh", "https://raw.githubusercontent.com/Withso/zeros/main", ".local-zeros-alpha"], ["stable", "apps/web/public/install.sh", "https://zeros.build", ".local-zeros"]])(
  "names in %s the one line for each system that installs Zeros and sets the computer up", async (channel, script, from, folder) => {
    vi.resetModules();
    vi.stubEnv("VITE_ZEROS_CHANNEL", channel);
    onTestFinished(() => { vi.unstubAllEnvs(); vi.resetModules(); });
    const { AddMachine } = await import("../machine-pairing");
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(AddMachine, { onClose: () => {} } as never)));
    const [unix, windows, ...more] = [...document.querySelectorAll("code")].map(line => line.textContent!);
    expect(more).toEqual([]);
    expect(unix).toBe(`curl -fsSL ${from}/install.sh | sh && ~/${folder}/install/zeros setup`);
    expect(windows).toBe(`irm ${from}/install.ps1 | iex; if (!$LASTEXITCODE) { & "$env:USERPROFILE\\${folder}\\install\\zeros" setup }`);
    // The folder and the address are the installer's own.
    const powershell = script.replace(".sh", ".ps1");
    for (const [file, first, place] of [[script, unix!.slice(0, unix!.indexOf(" && ")), `~/${folder}`], [powershell, windows!.slice(0, windows!.indexOf(";")), folder]] as const) {
      expect(readFileSync(file, "utf8")).toContain(`${first}\n`);
      expect(readFileSync(file, "utf8")).toContain(`The program lies in ${place}`);
    }
  });

it.each([true, false])("sends one invitation, handles the code before the IPC reply, and cancels while waiting, named %s", async wrapped => {
  const { pair, answer, cancel } = mount();
  await click("Add machine");
  expect(dialog()?.textContent).toContain("zeros host invite");
  expect(dialog()?.textContent).toContain("It works once, for ten minutes. Too late, or the window is closed? Run the command again to get a new one.");
  await paste(JSON.stringify(wrapped ? { ...named, name: "stu\u202edio-\nlinux" } : invitation));
  expect(pair).toHaveBeenCalledTimes(1);
  expect(answer).toHaveBeenCalledExactlyOnceWith(id, true);
  const label = wrapped ? named.name : "the other computer";
  expect(dialog()?.textContent).toContain("Type this code on " + label);
  expect(dialog()?.textContent).toContain("7K4\u00a0PQ2");
  expect(dialog()?.textContent).toContain("Waiting for " + label + "…");
  expect(JSON.stringify(state.client!.snapshot()).includes(invitation.secret)).toBe(false);
  await click("Cancel");
  expect(cancel).toHaveBeenCalledExactlyOnceWith(id);
  expect(dialog()).toBeNull();
});

it("refuses damaged and expired invitations without forwarding, retaining or logging the text", async () => {
  const { pair } = mount();
  const log = vi.spyOn(console, "error");
  await click("Add machine");
  await paste("broken " + invitation.secret);
  const field = document.querySelector("textarea")!;
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(field.placeholder).toContain("isn’t valid");
  expect(dialog()?.querySelector('[role="alert"]')).toBeNull();
  await paste(JSON.stringify({ ...named, expiresAt: 1 }));
  expect(field.placeholder).toContain("expired");
  expect(field.value).toBe("");
  expect(pair).not.toHaveBeenCalled();
  expect(JSON.stringify(log.mock.calls).includes(invitation.secret)).toBe(false);
  expect(document.body.textContent?.includes(invitation.secret)).toBe(false);
  await click("Cancel");
});

it("cancels a late id without answering it", async () => {
  const { pair, cancel, answer } = mount();
  let finish!: () => void;
  pair.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true, pairingId: id }); }));
  await click("Add machine");
  await paste(JSON.stringify(named));
  await click("Cancel");
  await act(async () => finish());
  expect(cancel).toHaveBeenCalledExactlyOnceWith(id);
  expect(answer).not.toHaveBeenCalled();
});

it("offers to resume a sealed comparison on restart without asking for the invitation again", async () => {
  const { pair } = mount([pending]);
  await click("Add machine");
  expect(document.querySelector("textarea")).toBeNull();
  expect(dialog()?.textContent).toContain(named.name);
  expect(pair).not.toHaveBeenCalled();
  await click("Continue");
  expect(pair).toHaveBeenCalledExactlyOnceWith({ carrier: "relay", resume: alias });
});

it("explains the device limit when an invitation is pasted", async () => {
  const said = vi.spyOn(toast, "error");
  mount();
  await click("Add machine");
  await paste(JSON.stringify(named));
  await act(async () => send({ step: "failed", reason: "device-limit" }));
  expect(said).toHaveBeenCalledExactlyOnceWith("This computer can’t add another device. Remove a device you no longer use, then try again.");
});

it.each(["refused", "cancelled", "wrong-code"])("says in the dialog that the computer refused this Mac, until something new is typed: %s", async reason => {
  const said = vi.spyOn(toast, "error");
  const { pair } = mount();
  await click("Add machine");
  await paste(JSON.stringify(named));
  await act(async () => send({ step: "failed", reason }));
  const field = document.querySelector("textarea")!;
  expect([field.placeholder, field.getAttribute("aria-invalid"), dialog()?.textContent?.includes("7K4")]).toEqual([`${named.name} refused this Mac. Run the command there again.`, "true", false]);
  expect([said.mock.calls.length, pair.mock.calls.length]).toEqual([0, 1]);
  await act(async () => { field.value = "x"; field.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(field.placeholder).toBe("Paste the invitation");
});

describe("what a computer that was just added may use on GitHub", () => {
  /** Types the code over there. `answer` is what main says of the new computer's repositories. */
  async function added(answer: () => Promise<string[]>) {
    state.devices.mockImplementation(async (_command, args) => (args as { action?: string } | undefined)?.action === "added" ? answer() : []);
    mount();
    await click("Add machine");
    await paste(JSON.stringify(named));
    await act(async () => send({ step: "approved", host: { hostId: invitation.hostId } }));
    return () => state.devices.mock.calls.flatMap(([command, args]) => command === "remote_hosts_github" ? [args] : []);
  }

  it("names each repository once its list is there, and that counts from then on", async () => {
    let come!: (projects: string[]) => void;
    const asked = await added(() => new Promise(resolve => { come = resolve; }));
    expect(dialog()?.textContent).toContain("7K4\u00a0PQ2");
    expect(dialog()?.textContent).toContain("Waiting for " + named.name + "…");
    expect(asked()).toEqual([{ action: "added", hostId: invitation.hostId }]);
    await act(async () => come(["me/web", "me/api"]));
    expect(dialog()?.querySelector("h2")?.textContent).toBe(named.name + " is added");
    expect([...dialog()!.querySelectorAll("li")].map(item => item.textContent)).toEqual(["Uses me/web on GitHub as you", "Uses me/api on GitHub as you"]);
    expect(asked()).toEqual([{ action: "added", hostId: invitation.hostId }, { action: "shown", hostId: invitation.hostId }]);
    await click("Done");
    expect(dialog()).toBeNull();
    expect(asked()).toHaveLength(2);
  });

  it("counts nothing once the dialog was closed before that", async () => {
    let come!: (projects: string[]) => void;
    const asked = await added(() => new Promise(resolve => { come = resolve; }));
    await click("Cancel");
    await act(async () => come(["me/web"]));
    expect([dialog(), asked()]).toEqual([null, [{ action: "added", hostId: invitation.hostId }]]);
  });

  it.each([["without one", async () => []], ["without an answer", async () => { throw new Error("away"); }]])("closes as before %s", async (_name, answer) => {
    const asked = await added(answer);
    await settle();
    expect([dialog(), asked()]).toEqual([null, [{ action: "added", hostId: invitation.hostId }]]);
  });
});

it("calls a computer what it is called in Zeros, whatever its invitation says", async () => {
  state.listMachines.mockResolvedValue([listed("pr-test", 0, { hostId: invitation.hostId })]);
  const { pair } = mount();
  await settle();
  await click("Add machine");
  await paste(JSON.stringify({ ...named, name: "d75db2ed-a74" }));
  expect(pair).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ label: "pr-test" }));
  expect(dialog()?.textContent).toContain("Type this code on pr-test");
});

it.each(["relay-unavailable", "approval-unknown"])("removes the code and does not retry after %s", async reason => {
  const refused = vi.spyOn(toast, "error");
  const { pair } = mount();
  await click("Add machine");
  await paste(JSON.stringify(named));
  await act(async () => send({ step: "failed", reason }));
  expect(dialog()?.textContent).not.toContain("7K4");
  expect(refused).toHaveBeenCalledWith(expect.any(String));
  expect(dialog()?.querySelector('[role="alert"]')).toBeNull();
  expect(pair).toHaveBeenCalledTimes(1);
});

/** An entry's name, without the line under it. */
const entry = (item: HTMLElement) => item.querySelector("span > span")?.textContent ?? item.textContent;

it("forgets the exact offline pairing only after confirmation", async () => {
  state.machines = [machine];
  const { forget } = mount();
  await openRow("studio-linux");
  await press("Forget: studio-linux");
  expect(dialog()?.textContent).toContain("Forget studio-linux?");
  expect(dialog()?.textContent).toContain("This Mac loses access and deletes its saved chats. Workspaces stay on studio-linux.");
  expect(forget).not.toHaveBeenCalled();
  await answer("Forget");
  expect(forget).toHaveBeenCalledExactlyOnceWith(hostId, machine.pairing);
});

it.each([true, false])("offers Disconnect in the drawer's head for a reconnecting machine, online %s", async connected => {
  state.machines = [{ ...machine, connected, reconnects: true }];
  state.disconnect.mockResolvedValueOnce({ ok: false, reason: "unavailable" }).mockResolvedValueOnce({ ok: true });
  mount();
  await openRow("studio-linux");
  expect(await choose("studio-linux", "Disconnect")).toEqual(["Disconnect"]);
  await choose("studio-linux", "Disconnect");
  expect(state.disconnect).toHaveBeenCalledTimes(2);
  expect(!!button("Connect")).toBe(!connected);
});

it.each([
  ["not-a-member", "Your account no longer has access to this computer. Ask its administrator."],
  ["directory-expired", "This computer has been offline too long to check who may use it. Connect it to the internet, then try again."],
  ["access-revoked", "This Mac’s access to that computer has ended. Add it again."],
  ["relay-full", ""],
  ["not-connected", "Couldn’t connect to this machine."],
])("says why a computer refused Connect: %s", async (reason, words) => {
  const error = vi.spyOn(toast, "error");
  onTestFinished(() => error.mockRestore());
  state.machines = [machine];
  state.connect.mockResolvedValueOnce({ ok: false, reason });
  mount();
  await openRow("studio-linux");
  await click("Connect");
  if (words) expect(error).toHaveBeenCalledExactlyOnceWith(words);
  else expect(error).not.toHaveBeenCalled();
});

it("closes when the approved host already has saved history and reconnects", async () => {
  mount();
  await click("Add machine");
  await paste(JSON.stringify(named));
  await act(async () => send({ step: "approved", host: {
    ...machine, hostKeyFingerprint: "SHA256:host", carrier: "relay", sshKeyFingerprint: null, lastSeen: null,
    repositoryLabels: {}, state: null, grant: { repositories: {} }, savesHistory: true, reconnects: true,
  } }));
  expect(dialog()).toBeNull();
});

it("does not accept an invitation in a second, unauthorized window", async () => {
  const refused = vi.spyOn(toast, "error");
  const { pair } = mount();
  vi.spyOn(state.client!, "refresh").mockRejectedValue(new Error("not authorized"));
  await click("Add machine");
  expect(document.querySelector("textarea")?.disabled).toBe(true);
  expect(refused).toHaveBeenCalledWith(expect.any(String));
  expect(dialog()?.querySelector('[role="alert"]')).toBeNull();
  expect(pair).not.toHaveBeenCalled();
});

it("discards the copied text on Cancel without submitting it or putting it in storage", async () => {
  const { pair, cancel } = mount();
  const writes = vi.spyOn(Storage.prototype, "setItem");
  await click("Add machine");
  const field = document.querySelector("textarea")!;
  field.value = JSON.stringify(named);
  await click("Cancel");
  expect(field.value).toBe("");
  expect(pair).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect(JSON.stringify(writes.mock.calls).includes(invitation.secret)).toBe(false);
});

it("cancels before comparison, without acting on a late code", async () => {
  const { pair, cancel, answer } = mount();
  pair.mockResolvedValueOnce({ ok: true, pairingId: id });
  await click("Add machine");
  await paste(JSON.stringify(named));
  await click("Cancel");
  await act(async () => send({ step: "confirm-code", code }));
  expect(answer).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledExactlyOnceWith(id);
});

it("keeps pasted text out of errors, saved preferences and logs when main fails", async () => {
  const refused = vi.spyOn(toast, "error");
  const { pair } = mount();
  const writes = vi.spyOn(Storage.prototype, "setItem");
  const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
  pair.mockRejectedValueOnce(new Error(invitation.secret));
  await click("Add machine");
  await paste(JSON.stringify(named));
  expect(refused).toHaveBeenCalledWith(expect.any(String));
  expect(dialog()?.querySelector('[role="alert"]')).toBeNull();
  expect(document.body.innerHTML.includes(invitation.secret)).toBe(false);
  for (const mock of [writes, ...logs]) expect(JSON.stringify(mock.mock.calls).includes(invitation.secret)).toBe(false);
});

it("does not resume expired comparisons or reveal the old code", async () => {
  const { pair } = mount([{ ...pending, expiresAt: 1 }]);
  await click("Add machine");
  expect(document.querySelector("textarea")).toBeTruthy();
  expect(pair).not.toHaveBeenCalled();
});

it("abandons a valid saved invitation if the person declines to continue", async () => {
  const { abandon, pair } = mount([pending]);
  await click("Add machine");
  await click("Cancel");
  expect(abandon).toHaveBeenCalledExactlyOnceWith(alias);
  expect(pair).not.toHaveBeenCalled();
});


it("shows a paired device’s two independent permissions, allowing through main and withdrawing directly", async () => {
  const row = { key: "a".repeat(64), name: "Tablet", fullTerminal: true, untrackedFiles: false, canAllowFullTerminal: true };
  state.devices.mockResolvedValue([row]);
  mount();
  await act(async () => {});
  expect(document.body.textContent).toContain("Full terminal · Tracked files");
  const open = async () => {
    const trigger = document.querySelector<HTMLButtonElement>('[aria-label="More actions for Tablet"]')!;
    await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  };
  const choose = async (name: string) => act(async () => {
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === name)!.click();
  });
  await open();
  state.devices.mockResolvedValue([{ ...row, fullTerminal: false }]);
  await choose("Take away full terminal");
  expect(state.devices).toHaveBeenLastCalledWith("remote_hosts_local_devices", { key: row.key, consent: "full-terminal", allowed: false });
  expect(document.body.textContent).toContain("Restricted terminal · Tracked files");
  await open();
  expect(document.body.textContent).toContain("Allow full terminal…");
  let approve!: () => void;
  state.devices.mockReturnValueOnce(new Promise(resolve => {
    approve = () => resolve([{ ...row, fullTerminal: false, untrackedFiles: true }]);
  }));
  await choose("Show untracked files…");
  expect(state.devices).toHaveBeenLastCalledWith("remote_hosts_local_devices", { key: row.key, consent: "untracked-files", allowed: true });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => approve());
  expect(document.body.textContent).toContain("Restricted terminal · All files");
  await open();
  expect(document.body.textContent).toContain("Hide untracked files");
});

it("offers nothing about untracked files on one's own computer, where they are always shown", async () => {
  state.devices.mockResolvedValue([{ key: "a".repeat(64), name: "Tablet", fullTerminal: false, untrackedFiles: "always", canAllowFullTerminal: true }]);
  mount();
  await act(async () => {});
  expect(document.body.textContent).toContain("Restricted terminal · All files");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="More actions for Tablet"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect([...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toEqual(["Allow full terminal…"]);
});

it("shows who may open this Mac's app, and removes one after a question", async () => {
  const error = vi.spyOn(toast, "error").mockImplementation(() => ""), addedAt = new Date(2026, 11, 22).getTime();
  const air = { key: "b".repeat(64), name: "MacBook Air", addedAt, connected: true }, tower = { key: "c".repeat(64), name: "tower", addedAt, connected: false };
  const day = new Date(addedAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  let rows = [air, tower], fails = true;
  state.devices.mockImplementation(async (command: string, args: { key?: string; remove?: true }) => {
    if (command !== "remote_hosts_local_devices") return null;
    if (args.remove && fails) throw new Error("private detail");
    if (args.remove) rows = rows.filter(row => row.key !== args.key);
    return rows;
  });
  mount();
  await settle();
  expect([air, tower].map(row => rowOf(row.name))).toEqual([`MacBook AirConnected · Added ${day}`, `towerAdded ${day}`]);
  expect(await choose("MacBook Air", "Remove")).toEqual(["Remove"]);
  expect(dialog()?.textContent).toContain("Remove MacBook Air?It can no longer open this Mac, and agents it started here stop. It deletes its saved chats when it next connects. You can add it again later.");
  await click("Cancel");
  expect(state.devices).not.toHaveBeenCalledWith("remote_hosts_local_devices", { key: air.key, remove: true });
  await choose("MacBook Air", "Remove");
  await click("Remove");
  await settle();
  expect(error.mock.calls).toEqual([["Couldn’t remove this device."]]);
  expect([!!dialog(), !!rowOf("MacBook Air")]).toEqual([true, true]);
  fails = false;
  await click("Remove");
  await settle();
  expect([dialog(), rowOf("MacBook Air"), !!rowOf("tower")]).toEqual([null, undefined, true]);
  expect(error).toHaveBeenCalledOnce();
});

it("keeps the devices and says so when a change fails", async () => {
  const refused = vi.spyOn(toast, "error").mockReturnValue(1);
  onTestFinished(() => refused.mockRestore());
  state.devices.mockResolvedValue([{ key: "a".repeat(64), name: "Tablet", fullTerminal: true, untrackedFiles: false, canAllowFullTerminal: true }]);
  mount();
  await act(async () => {});
  await act(async () => document.querySelector('[aria-label="More actions for Tablet"]')!
    .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  state.devices.mockRejectedValueOnce(new Error("private detail"));
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Take away full terminal")!.click());
  expect(refused.mock.calls).toEqual([["Couldn't change that device. Try again."]]);
  expect(document.body.textContent).toContain("Full terminal · Tracked files");
  expect(document.querySelector<HTMLButtonElement>('[aria-label="More actions for Tablet"]')!.disabled).toBe(false);
});

const MINUTE = 60_000, thisMac = crypto.randomUUID();
const listed = (name: string, seen: number | null, more: object = {}) => ({
  machineId: crypto.randomUUID(), kind: "personal", organizationId: null, name, hostId: crypto.randomUUID(), profileId: crypto.randomUUID(), hostKey: key(),
  lastAnsweredAt: seen === null ? null : new Date(Date.now() - seen).toISOString(), administer: true, devices: [], ...more,
});
/** Main's answers: which computer this Mac is, and whether a removal worked. */
const main = (macAccess: () => unknown, removed: () => unknown = () => true) => state.devices.mockImplementation(async (command: string) =>
  command === "remote_hosts_mac_access" ? macAccess() : command === "remote_hosts_remove_machine" ? removed() : []);
const known = () => ({ enabled: true, selection: "all", projects: [], hostId: thisMac });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve)); });
const rowOf = (name: string) => [...document.querySelectorAll("bdi")].find(row => row.textContent === name)?.parentElement?.parentElement?.textContent;
/** The ways to end it that its drawer offers. */
const endings = () => [...drawer()!.querySelectorAll('[aria-label="Remove"] .text-fg1')].map(label => label.textContent);
const choose = async (name: string, item: string) => {
  await act(async () => {
    document.querySelector(`[aria-label="More actions for ${name}"]`)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')], names = items.map(entry);
  await act(async () => items.find(row => entry(row) === item)!.click());
  return names;
};

it("lists the person's own computers that this Mac doesn't have, after the ones it has, and never this Mac or a host on it", async () => {
  const onThisMac = { name: "this-mac-host", hostId: crypto.randomUUID(), pairing: "b".repeat(32), connected: true, local: true as const };
  state.machines = [machine, onThisMac];
  main(known);
  state.listMachines.mockResolvedValue([listed("this-mac", 0, { hostId: thisMac }), listed("this-mac-host", 0, { hostId: onThisMac.hostId }), listed("old-mac", 3 * 24 * 60 * MINUTE), listed("tower", 9 * MINUTE),
    listed("den", 10 * MINUTE), listed("new-box", null), listed("office", 0, { kind: "organization", organizationId: crypto.randomUUID() }), listed("studio-linux", 0, { hostId })]);
  mount();
  await settle();
  expect([...document.querySelectorAll("bdi")].map(row => row.textContent)).toEqual(["studio-linux", "this-mac-host", "old-mac", "tower", "den", "new-box"]);
  expect([...document.querySelectorAll('[aria-label^="Add "]')].map(add => add.getAttribute("aria-label"))).toEqual(["Add old-mac", "Add tower", "Add den", "Add new-box"]);
  expect(["studio-linux", "old-mac", "tower", "den", "new-box"].map(rowOf)).toEqual(["studio-linuxOffline", "old-macNot added on this Mac · Last seen 3 days ago",
    "towerNot added on this Mac · Online", "denNot added on this Mac · Last seen 10 minutes ago", "new-boxNot added on this Mac"]);
});

it.each([[true, "Online"], [false, "Offline"], ["paused", "Paused by Zeros"]] as const)("shows a computer set up on this Mac among the others, with This Mac before its state, connected: %s", async (connected, said) => {
  const onThisMac = { name: "studio", hostId: crypto.randomUUID(), pairing: "b".repeat(32), connected: connected === true, local: true as const, ...(connected === "paused" && { paused: true as const }) };
  state.machines = [onThisMac];
  main(known);
  state.listMachines.mockResolvedValue([listed("studio", 0, { hostId: onThisMac.hostId })]);
  mount();
  await settle();
  expect(rowOf("studio")).toBe(`studioThis Mac · ${said}`);
  await openRow("studio");
  // The app keeps it connected by itself: a Disconnect would only be refused.
  expect([drawer()!.querySelector('[aria-label="More actions for studio"]'), !!button("Connect")]).toEqual([null, connected !== true]);
  expect(drawer()!.querySelector("h2")!.parentElement!.textContent).toContain("This Mac");
  await press("Forget: studio");
  expect(dialog()?.textContent).toContain("studio");
});

/** Presses Add beside studio, whose pairing then goes as the test says. */
async function add(saved: object[] = []) {
  const studio = listed("studio", 0, { hostId });
  main(known);
  state.listMachines.mockResolvedValue([studio]);
  const world = mount(saved);
  world.pair.mockImplementation(async () => ({ ok: true, pairingId: id }));
  await settle();
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Add studio"]')!.click());
  await settle();
  const step = (progress: object) => act(async () => send(progress));
  return { ...world, studio, step };
}
const title = () => dialog()?.querySelector("h2")?.textContent;

it("adds the person's own computer from its row, without a line: the code comes by itself, then one question", async () => {
  const w = await add();
  expect(w.pair).toHaveBeenCalledExactlyOnceWith({ carrier: "relay", machineId: w.studio.machineId });
  expect([title(), dialog()!.querySelector("textarea"), dialog()!.querySelector("code"), dialog()!.querySelector('[aria-busy="true"]') !== null]).toEqual(["Add studio", null, null, true]);
  await w.step({ step: "run-setup" });
  expect(dialog()!.querySelector("code")!.textContent).toBe("zeros setup");
  expect(dialog()!.textContent).toContain("Waiting for studio…");
  await w.step({ step: "connecting" });
  await w.step({ step: "confirm-code", code });
  expect([title(), dialog()!.textContent!.includes("7K4\u00a0PQ2"), w.answer.mock.calls]).toEqual(["Type this code on studio", true, [[id, true]]]);
  await w.step({ step: "confirm-connected", expiresAt: code.expiresAt });
  expect([title(), dialog()!.textContent!.includes("7K4")]).toEqual(["Does studio say “Connected”?", false]);
  // Neither Enter nor the shortcut answers it.
  expect(document.activeElement).not.toBe(button("Yes"));
  for (const held of [{}, { metaKey: true }, { ctrlKey: true }])
    await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ...held, bubbles: true })); });
  expect(w.answer).toHaveBeenCalledOnce();
  w.answer.mockImplementationOnce(async () => ({ ok: true }));
  await click("Yes");
  expect(w.answer.mock.calls).toEqual([[id, true], [id, true]]);
  expect([button("Yes").disabled, button("No").disabled]).toEqual([true, true]);
  await w.step({ step: "approved", host: { hostId } });
  expect([dialog(), w.cancel.mock.calls.length]).toEqual([null, 0]);
});

it("leaves the answered question until it knows what programs there may use on GitHub", async () => {
  const w = await add();
  let lists!: (projects: string[]) => void;
  const rest = state.devices.getMockImplementation()!;
  state.devices.mockImplementation((command: string, args: { action?: string }) => command === "remote_hosts_github" && args.action === "added" ? new Promise(resolve => { lists = resolve; }) : rest(command, args));
  await w.step({ step: "confirm-connected", expiresAt: code.expiresAt });
  w.answer.mockImplementationOnce(async () => ({ ok: true }));
  await click("Yes");
  await w.step({ step: "approved", host: { hostId } });
  expect([title(), button("Yes").disabled, button("No").disabled]).toEqual(["Does studio say “Connected”?", true, true]);
  await act(async () => lists(["withso/web"]));
  expect([title(), dialog()!.textContent!.includes("Uses withso/web on GitHub as you")]).toEqual(["studio is added", true]);
});

it("keeps nothing after a No, and starts anew only when asked", async () => {
  const said = vi.spyOn(toast, "error"), w = await add();
  await w.step({ step: "confirm-connected", expiresAt: code.expiresAt });
  w.answer.mockImplementationOnce(async () => ({ ok: true }));
  await click("No");
  expect(w.answer).toHaveBeenCalledExactlyOnceWith(id, false);
  await w.step({ step: "failed", reason: "not-seen" });
  expect([title(), dialog()!.querySelector('[role="alert"]')?.textContent]).toEqual(["Add studio", "studio wasn’t added. Try again, or paste its line under Add machine."]);
  expect([w.pair.mock.calls.length, said.mock.calls.length]).toEqual([1, 0]);
  await click("Try again");
  expect(w.pair).toHaveBeenCalledTimes(2);
  expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
});

it.each([
  ["adding-another", "Another device is being added to studio. Try again in a few minutes."],
  ["too-many-tries", "Too many tries. Wait ten minutes, or paste its line under Add machine."],
  ["device-limit", "This computer can’t add another device. Remove a device you no longer use, then try again."],
  ["too-many-codes", "Too many tries. Wait ten minutes, or paste its line under Add machine."],
  ["wrong-code", "studio refused this Mac. Run the command there and try again."],
  ["expired", "studio wasn’t added within ten minutes. Try again."],
  ["unavailable", "Couldn’t reach studio. Check that it’s online and try again."],
])("says in the dialog why its own computer wasn't added: %s", async (reason, words) => {
  const said = vi.spyOn(toast, "error"), w = await add();
  await w.step({ step: "failed", reason });
  expect([dialog()!.querySelector('[role="alert"]')?.textContent, said.mock.calls.length]).toEqual([words, 0]);
});

it("ends the wait for its own computer with the dialog, and goes on with one that the app's end cut off", async () => {
  const w = await add();
  await w.step({ step: "run-setup" });
  await click("Cancel");
  expect([w.cancel.mock.calls, dialog()]).toEqual([[[id]], null]);
  act(() => root.unmount());
  document.body.replaceChildren();
  state.generation += 1;
  const again = await add([pending, { ...pending, hostId: crypto.randomUUID(), alias: "zeros-" + crypto.randomUUID() }]);
  expect([dialog()!.textContent!.includes("Continue adding studio?"), again.pair.mock.calls.length]).toEqual([true, 0]);
  await click("Continue");
  expect(again.pair).toHaveBeenCalledExactlyOnceWith({ carrier: "relay", resume: alias });
});

it("leaves a computer that waits from elsewhere out of the one that was pressed", async () => {
  const w = await add([{ ...pending, hostId: crypto.randomUUID() }]);
  expect(w.pair).toHaveBeenCalledExactlyOnceWith({ carrier: "relay", machineId: w.studio.machineId });
});

it.each([true, false])("offers Add again where Zeros took this Mac off, for the person's own computer: %s", async own => {
  state.machines = [{ ...machine, takenOff: true, organizationId: null }];
  main(known);
  state.listMachines.mockResolvedValue(own ? [listed("studio-linux", 0, { hostId })] : []);
  const { pair } = mount();
  pair.mockImplementation(async () => ({ ok: true, pairingId: id }));
  await settle();
  const row = document.querySelector<HTMLButtonElement>('[aria-label="Add studio-linux"]');
  expect(!!row).toBe(own);
  if (!row) return;
  await act(async () => row.click());
  await settle();
  expect(pair).toHaveBeenCalledExactlyOnceWith({ carrier: "relay", machineId: expect.any(String) });
});

it.each([true, false])("says that there is no access any more, connected or not: %s", async connected => {
  state.machines = [{ ...machine, connected, noAccess: true }];
  mount();
  await settle();
  expect(rowOf("studio-linux")).toBe("studio-linuxNo access");
});

it("offers no Connect for the person's own computer that this Mac was taken off, only Forget", async () => {
  state.machines = [{ ...machine, connected: false, takenOff: true, organizationId: null }];
  mount();
  await settle();
  expect(rowOf("studio-linux")).toBe("studio-linuxNot added on this Mac");
  expect(await choose("studio-linux", "Forget")).toEqual(["Forget"]);
});

it.each([true, false])("says that the computer itself ended this Mac's access, and adds it again, in the account: %s", async inAccount => {
  state.machines = [{ ...machine, takenOff: true, endedBy: "computer", organizationId: null }];
  main(known);
  state.listMachines.mockResolvedValue(inAccount ? [listed("studio-linux", 0, { hostId })] : []);
  const { pair } = mount();
  pair.mockImplementation(async () => ({ ok: true, pairingId: id }));
  await settle();
  expect(rowOf("studio-linux")).toBe("studio-linuxEnded this Mac’s access");
  const again = button("Add again");
  expect(again.getAttribute("aria-label")).toBe("Add studio-linux again");
  await act(async () => again.click());
  await settle();
  expect(dialog()).not.toBeNull();
  // One that is in nobody's account only its own invitation adds.
  expect(pair.mock.calls).toEqual(inAccount ? [[{ carrier: "relay", machineId: expect.any(String) }]] : []);
  expect(!!document.querySelector("textarea")).toBe(!inAccount);
});

it("adds the computer that a notice named, also while another one's drawer is open", async () => {
  const other = { ...machine, name: "office", hostId: crypto.randomUUID(), pairing: "b".repeat(32), organizationId: null };
  state.machines = [{ ...machine, takenOff: true, endedBy: "computer", organizationId: null }, other];
  main(known);
  const mine = listed("studio-linux", 0, { hostId });
  state.listMachines.mockResolvedValue([mine]);
  const { pair } = mount();
  await settle();
  await openRow("office");
  await act(async () => requestMachineAddition(hostId));
  await settle();
  expect([opened, drawer()]).toEqual([[other.hostId, null], null]);
  expect(pair).toHaveBeenCalledExactlyOnceWith({ carrier: "relay", machineId: mine.machineId });
  await click("Cancel");
  draw();
  await settle();
  expect([dialog(), pair.mock.calls.length]).toEqual([null, 1]);
});

it("leaves it to the notice to say how the access ended that a press on Connect ran into", async () => {
  const error = vi.spyOn(toast, "error").mockImplementation(() => "");
  state.machines = [{ ...machine, organizationId: null }];
  state.connect.mockImplementation(async () => {
    state.machines = [{ ...machine, organizationId: null, takenOff: true, endedBy: "computer" }];
    return { ok: false, reason: "access-revoked" };
  });
  mount();
  await openRow("studio-linux");
  await click("Connect");
  await settle();
  expect(error).not.toHaveBeenCalled();
  // And its row, without a drawer now, adds it again.
  draw();
  expect([drawer(), !!button("Add again")]).toEqual([null, true]);
});

it("counts on since a computer was last seen, at the minute and only while the page shows", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  state.machines = [Object.assign({}, machine, { cause: "relay-host-offline", lastSeen: Date.now() - 110_000 })];
  main(known);
  state.listMachines.mockResolvedValue([listed("old-mac", 659_000)]);
  mount();
  await wait(0);
  const ages = () => [rowOf("studio-linux"), rowOf("old-mac")].map(text => /Last seen (.*?) ago/.exec(text ?? "")?.[1]);
  expect(ages()).toEqual(["1 minute", "10 minutes"]);
  await wait(1_000);
  expect(ages()).toEqual(["1 minute", "11 minutes"]);
  await wait(9_000);
  expect(ages()).toEqual(["2 minutes", "11 minutes"]);
  await wait(120_000);
  expect(ages()).toEqual(["4 minutes", "13 minutes"]);
  draw({ surfaceActive: false });
  const timers = vi.getTimerCount();
  draw();
  expect(vi.getTimerCount()).toBe(timers + 2);
});

it.each([["hasn't said which computer it is", undefined, 0], ["can't be reached itself", null, 1]])("while this Mac %s, shows its other computers: %s", async (_, view, shown) => {
  main(() => view === undefined ? { ...known(), hostId: undefined } : view);
  state.listMachines.mockResolvedValue([listed("old-mac", 0)]);
  mount();
  await settle();
  expect(document.querySelectorAll("bdi")).toHaveLength(shown);
});

it("removes one after a question, says so, and takes its row away at once", async () => {
  const error = vi.spyOn(toast, "error").mockImplementation(() => ""), success = vi.spyOn(toast, "success").mockImplementation(() => ""), old = listed("old-mac", 0), removed = vi.fn(async () => true);
  main(known, removed);
  state.listMachines.mockResolvedValue([old]);
  mount();
  await settle();
  expect(await choose("old-mac", "Remove from account")).toEqual(["Remove from account"]);
  expect(dialog()?.textContent).toContain("Remove old-mac from your account?");
  expect(dialog()?.textContent).toContain("All your devices lose access and delete their saved chats. Workspaces stay on old-mac. You can add it again later.");
  await click("Cancel");
  expect(removed).not.toHaveBeenCalled();
  await choose("old-mac", "Remove from account");
  await click("Remove");
  await settle();
  expect(state.devices).toHaveBeenCalledWith("remote_hosts_remove_machine", { machineId: old.machineId });
  expect([dialog(), rowOf("old-mac")]).toEqual([null, undefined]);
  expect(error).not.toHaveBeenCalled();
  expect(success.mock.calls).toEqual([["old-mac was removed."]]);
});

it("offers no computer to add that just left the account", async () => {
  main(known);
  state.listMachines.mockResolvedValue([listed("studio-linux", 0, { hostId }), listed("old-mac", 0)]);
  mount();
  await settle();
  expect(rowOf("studio-linux")).toBe("studio-linuxNot added on this Mac · Online");
  act(() => dropHost(hostId));
  expect([rowOf("studio-linux"), rowOf("old-mac")]).toEqual([undefined, "old-macNot added on this Mac · Online"]);
});

it("offers to remove one from the account as soon as it was added", async () => {
  main(known);
  mount();
  await settle();
  await click("Add machine");
  await paste(JSON.stringify(named));
  state.machines = [machine];
  state.listMachines.mockResolvedValue([listed("studio-linux", 0, { hostId })]);
  await act(async () => send({ step: "approved", host: {
    name: machine.name, hostId, connected: false, state: null, hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, repositoryLabels: {}, lastSeen: 1,
    grant: { repositories: {} }, pairing: machine.pairing,
  } }));
  await settle();
  expect(dialog()).toBeNull();
  await openRow("studio-linux");
  expect(endings()).toEqual(["Forget", "Remove from account"]);
});

it("forgets its own pairing with a computer it removed, and offers that only for the person's own", async () => {
  const office = { ...machine, name: "office", hostId: crypto.randomUUID(), pairing: "b".repeat(32) };
  state.machines = [machine, office];
  main(known);
  state.listMachines.mockResolvedValue([listed("studio-linux", 0, { hostId }), listed("office", 0, { hostId: office.hostId, kind: "organization", organizationId: crypto.randomUUID() })]);
  const { forget } = mount();
  await settle();
  await openRow("office");
  expect(endings()).toEqual(["Forget"]);
  await openRow("studio-linux");
  expect(endings()).toEqual(["Forget", "Remove from account"]);
  await press("Remove from account: studio-linux");
  await answer("Remove");
  await settle();
  expect(forget).toHaveBeenCalledExactlyOnceWith(hostId, machine.pairing);
});

it.each([["says no", async () => false], ["fails", async () => { throw new Error("gone"); }]])("keeps the row and says so when main %s", async (_, removed) => {
  const error = vi.spyOn(toast, "error").mockImplementation(() => ""), success = vi.spyOn(toast, "success").mockImplementation(() => "");
  state.machines = [machine];
  main(known, removed);
  state.listMachines.mockResolvedValue([listed("studio-linux", 0, { hostId })]);
  const { forget } = mount();
  await settle();
  await openRow("studio-linux");
  await press("Remove from account: studio-linux");
  await answer("Remove");
  await settle();
  expect(error.mock.calls).toEqual([["Couldn’t remove this machine."]]);
  expect(dialog()).not.toBeNull();
  await click("Cancel");
  expect([rowOf("studio-linux"), forget.mock.calls, success.mock.calls]).toEqual(["studio-linuxOffline", [], []]);
});

it("says in the drawer what each way of ending it does, and asks before it does", async () => {
  state.machines = [{ ...machine, organizationId: null, connected: true, reconnects: true }];
  main(known);
  state.listMachines.mockResolvedValue([listed("studio-linux", 0, { hostId })]);
  mount();
  await settle();
  await openRow("studio-linux");
  for (const line of ["ForgetRemoves it from this Mac only", "Remove from accountRemoves it from all your devices"]) expect(drawer()!.textContent).toContain(line);
  await press("Forget: studio-linux");
  expect(dialog()?.textContent).toContain("Forget studio-linux?");
  await click("Cancel");
  await press("Remove from account: studio-linux");
  expect(dialog()?.textContent).toContain("Remove studio-linux from your account?");
});

it("says at a computer that Zeros paused, instead of Offline", async () => {
  state.machines = [{ ...machine, reconnects: true, paused: true }];
  main(known);
  state.listMachines.mockResolvedValue([listed("studio-linux", 0, { hostId })]);
  mount();
  await settle();
  expect(rowOf("studio-linux")).toBe("studio-linuxPaused by Zeros");
});

it("offers to try again when Zeros' list can't be loaded, and keeps the ones it has", async () => {
  state.machines = [machine];
  main(known);
  state.listMachines.mockRejectedValue(new Error("offline"));
  mount();
  await vi.waitFor(async () => { await settle(); expect(button("Retry")).toBeDefined(); }, { timeout: 10_000 });
  expect(document.body.textContent).toContain("Couldn’t load your other machines.");
  expect(rowOf("studio-linux")).toBe("studio-linuxOffline");
  state.listMachines.mockResolvedValue([listed("old-mac", 0)]);
  await click("Retry");
  await settle();
  expect([button("Retry"), rowOf("old-mac")]).toEqual([undefined, "old-macNot added on this Mac · Online"]);
});

it.each([[null, "This Mac’s access to that computer has ended. Add it again."], [crypto.randomUUID(), "Your account no longer has access to this computer. Ask its administrator."]])(
  "says who can help when a computer of organization %s doesn't know this person any more", async (organizationId, words) => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => "");
    state.machines = [{ ...machine, organizationId }];
    state.connect.mockResolvedValue({ ok: false, reason: "not-a-member" });
    mount();
    await openRow("studio-linux");
    await click("Connect");
    await settle();
    expect(error.mock.calls.map(([said]) => said)).toEqual([words]);
  });

it("opens each computer beside the list with what this person may do there", async () => {
  const office = { ...machine, name: "office", hostId: crypto.randomUUID(), pairing: "b".repeat(32), organizationId: crypto.randomUUID() };
  const colleague = { ...office, name: "colleague", hostId: crypto.randomUUID(), pairing: "c".repeat(32) }, unknown = { ...machine, name: "unknown", hostId: crypto.randomUUID(), pairing: "d".repeat(32) };
  state.machines = [{ ...machine, organizationId: null }, office, colleague, unknown];
  main(known);
  state.listMachines.mockResolvedValue([listed("office", 0, { hostId: office.hostId, kind: "organization", organizationId: office.organizationId }), listed("colleague", 0, { hostId: colleague.hostId, kind: "organization", organizationId: office.organizationId, administer: false }), listed("elsewhere", 0)]);
  mount();
  await settle();
  // One that this Mac was never added to is added in its row.
  await openRow("elsewhere");
  expect([opened, row("elsewhere"), drawer()]).toEqual([[], null, null]);
  const sections = async (name: string) => {
    await openRow(name);
    const { machines, onPage } = approvals.mock.lastCall![0];
    expect([onPage, machines.map(each => each.name)]).toEqual([true, [name]]);
    return drawer()!.querySelector("[data-side-drawer-body]")!.textContent!;
  };
  expect(await sections("studio-linux")).toMatch(/Agents of studio-linux, own: true, aMachineNamestudio-linuxForget/);
  expect(await sections("office")).toMatch(/People of officeAgents of office, own: false, bMachineNameoffice/);
  // Nobody there said whose it is, or that this person manages it.
  for (const name of ["colleague", "unknown"]) expect(await sections(name)).toMatch(new RegExp(`States of ${name}MachineName${name}Forget`));
  expect(opened).toEqual([hostId, office.hostId, colleague.hostId, unknown.hostId]);
});

it("says which row is open, and gives the focus back to it once the drawer closes", async () => {
  const office = { ...machine, name: "office", hostId: crypto.randomUUID(), pairing: "b".repeat(32) };
  state.machines = [machine, office];
  mount();
  const states = () => [row("studio-linux"), row("office")].map(each => [each!.getAttribute("aria-haspopup"), each!.getAttribute("aria-expanded")]);
  expect(states()).toEqual([["dialog", "false"], ["dialog", "false"]]);
  const escape = (target: Element) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  for (const close of [() => press("Close"), () => escape(document.activeElement!), () => escape(row("studio-linux")!)]) {
    await openRow("studio-linux");
    await openRow("office");
    expect([states(), drawer()!.querySelector("h2")!.textContent]).toEqual([[["dialog", "false"], ["dialog", "true"]], "office"]);
    drawer()!.querySelector("h2")!.focus();
    await close();
    expect([drawer(), document.activeElement === row("office")]).toEqual([null, true]);
  }
});

it("shows the drawer only while its place shows, and keeps who it was for", async () => {
  state.machines = [machine];
  mount();
  await openRow("studio-linux");
  draw({ mode: "full" });
  expect(drawer()!.dataset.sideDrawer).toBe("full");
  draw({ surfaceActive: false });
  await act(async () => { drawer()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect([drawer()!.querySelector("h2")!.textContent, opened]).toEqual(["studio-linux", [hostId]]);
});

it("opens the person's own computer that was off since the app started", async () => {
  state.machines = [machine];
  main(known);
  state.listMachines.mockResolvedValue([listed("studio-linux", 0, { hostId })]);
  mount();
  await settle();
  await openRow("studio-linux");
  expect([opened, drawer()!.textContent!.includes("own: true")]).toEqual([[hostId], true]);
});

it.each([["forgotten", () => []], ["ended there", () => [{ ...machine, organizationId: null, takenOff: true as const, endedBy: "computer" as const }]]])("closes the drawer of a computer that is %s meanwhile", async (_, left) => {
  state.machines = [{ ...machine, organizationId: null }];
  mount();
  await openRow("studio-linux");
  state.machines = left();
  draw();
  expect([opened.at(-1), drawer(), !!button("Add machine")]).toEqual([null, null, true]);
});

it("opens the computer another page asked for, once it is known to be this person's", async () => {
  state.machines = [machine];
  mount();
  act(() => requestMachineSettings(hostId));
  expect(opened).toEqual([]);
  state.machines = [{ ...machine, organizationId: null }];
  draw();
  expect(opened).toEqual([hostId]);
  await press("Close");
  draw();
  expect(opened).toEqual([hostId, null]);
  // Nobody is taken there later for a page they left.
  state.machines = [];
  draw();
  act(() => requestMachineSettings(hostId, "codex"));
  expect(askedForMachineAgent()).toEqual({ hostId, provider: "codex" });
  draw({ surfaceActive: false });
  expect(askedForMachineAgent()).toBeNull();
  state.machines = [{ ...machine, organizationId: null }];
  draw();
  expect(opened).toHaveLength(2);
});

it.each([
  [{ cause: "relay-host-offline", lastSeen: Date.now() - 7_200_000 }, "Offline · Last seen 2 hours ago", "Last seen 2 hours ago"],
  [{ cause: "relay-host-offline", expired: true }, "This computer has been offline too long to check who may use it. Connect it to the internet, then try again."],
  [{ state: "relay-full", cause: "offline" }, "This computer is offline."],
  [{ state: "relay-full", paused: true }, "Paused by Zeros"],
  [{ cause: "relay-host-stale" }, "Offline", "Can’t be reached. It may be off or asleep."],
  [{ cause: "relay-unavailable" }, "Zeros can’t be reached."],
  [{ cause: "offline" }, "This computer is offline."],
  [{ state: "relay-full" }, "This computer has as many devices connected as it can take. Try again when one has left."],
  [{ state: "device-key-changed", cause: "offline" }, "This computer no longer has the identity you added. Check that it’s the same computer, then add it again."],
  [{ state: "ssh-key-changed" }, "This computer’s SSH key changed. Check that it’s the same computer, then add it again."],
  [{ state: "access-expired" }, "This Mac’s access to that computer has ended. Add it again."],
  [{ recovering: true }, "Online"],
  [{ cause: "update-required" }, "This computer now checks who is using it. Update Zeros on this device, then connect again."],
  [{ cause: "relay-quota" }, "Offline"],
] as [object, string, string?][])("shows only the known reason %j, in its row and in its drawer", async (change, words, there = words) => {
  state.machines = [{ ...machine, ...change }];
  mount();
  expect(rowOf("studio-linux")).toBe("studio-linux" + words);
  await openRow("studio-linux");
  expect(drawer()!.textContent!.includes("Connection" + there)).toBe(words !== "Online");
});

it("shows the actual retry time in the local clock format", () => {
  const retryAt = Date.now() + 3600_000;
  state.machines = [Object.assign({}, machine, { state: "relay-allowance-used", retryAt })];
  mount();
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(retryAt);
  expect(document.body.textContent).toContain(`Used its connection allowance for today. Connects again at ${time}.`);
});
