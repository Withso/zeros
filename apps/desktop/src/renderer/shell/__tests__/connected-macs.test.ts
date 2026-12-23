// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../shared/ui/primitives";
import { ConnectedMacs, formatExpiresIn, type ConnectedMac } from "../conversation/connected-macs";

const now = Date.parse("2026-11-10T12:00:00Z");
const macs: ConnectedMac[] = [
  { deviceId: "d1", name: "Alex's MacBook Pro", thisMac: true, state: "available", reachable: true },
  { deviceId: "d2", name: "Studio", thisMac: false, state: "connected", expiresAt: now + 4 * 3600_000 + 60_000, reachable: true },
  { deviceId: "d3", name: "Old Mini", thisMac: false, state: "active", reachable: false },
  { deviceId: "d4", name: "Spare", thisMac: false, state: "available", reachable: true },
];
const text = (html: string) => html.replace(/<[^>]+>/g, "\n").replaceAll("&#x27;", "'").split("\n").map(line => line.trim()).filter(Boolean);
const render = (props: Partial<Parameters<typeof ConnectedMacs>[0]> = {}) =>
  renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(ConnectedMacs, { macs, now, onConnect: () => {}, onDisconnect: () => {}, ...props }) }));

describe("Connected Macs", () => {
  it("shows this Mac's folder and shared Git sizes with the credential and LFS limits", () => {
    const html = render({ macs: [{ ...macs[0]!, state: "connected" }], sync: {
      busy: false, onEnable: () => {}, onStop: () => {}, onChoose: () => {}, onOpenTerminal: () => {}, onReveal: () => {}, onCopyPath: () => {},
      status: { workspaceId: "w", state: "in_sync", problems: 0, storage: { storeId: "a".repeat(64), folderBytes: 2 * 1024 ** 2, sharedGitBytes: 12 * 1024 ** 2 } },
    } });
    expect(text(html)).toEqual(expect.arrayContaining(["Folder: 2 MB · Shared Git: 12 MB",
      "Git history downloads use your normal GitHub credentials on this Mac. Git LFS files are not downloaded."]));
    expect(html).not.toContain("a".repeat(64));
    expect(render()).not.toContain("Shared Git:");
  });

  it("says once, in place of every sync switch, that a project with several repositories cannot sync to a Mac yet", async () => {
    const { SEVERAL_REPOSITORIES_SYNC_UNAVAILABLE } = await import("../conversation/cloud-workspace-details");
    const sync = { busy: false, onEnable: () => {}, onStop: () => {}, onChoose: () => {}, onOpenTerminal: () => {}, onReveal: () => {}, onCopyPath: () => {}, status: null };
    const connected = [{ ...macs[0]!, state: "connected" as const }, macs[1]!];
    const html = render({ macs: connected, sync, onSetWanted: () => {}, syncUnavailable: SEVERAL_REPOSITORIES_SYNC_UNAVAILABLE });
    expect(text(html).filter(line => line === "Syncing to this Mac is not available for projects with several repositories yet.")).toHaveLength(1);
    expect(html).not.toContain("Sync to a local directory");
    expect(render({ macs: connected, sync, onSetWanted: () => {} })).toContain("Sync to a local directory");
  });

  it("keeps a project with several repositories unsyncable until its control plane says this Mac may sync each one", async () => {
    const { SEVERAL_REPOSITORIES_SYNC_UNAVAILABLE, workspaceSyncUnavailable } = await import("../conversation/cloud-workspace-details");
    const two = [{}, {}] as never[];
    expect(workspaceSyncUnavailable({ repositories: two, capabilities: {} })).toBe(SEVERAL_REPOSITORIES_SYNC_UNAVAILABLE);
    expect(workspaceSyncUnavailable({ repositories: two, capabilities: { syncRepositories: 1 } })).toBeUndefined();
    expect(workspaceSyncUnavailable({ capabilities: {} })).toBeUndefined();
  });

  it("lists This Mac and connected Macs with their state and one action each, and the rest collapsed under Other machines", () => {
    // Connect is issued by that Mac itself, so only This Mac offers it.
    expect(text(render())).toEqual(["Connected Macs", "Alex's MacBook Pro", "This Mac", "Not connected", "Connect",
      "Old Mini", "Active · offline", "Disconnect", "Studio", "Connected · expires in 4 h", "Disconnect", "Other machines (1)"]);
    expect(render()).toContain('aria-expanded="false"');
  });

  it("lists paired computers with their end and Add machine, only where Zeros pairs any", () => {
    const paired = { onAdd: () => {}, onConnect: () => {}, onDisconnect: () => {}, machines: [
      { machineId: "m1", name: "build-box", platform: "linux" as const, reachable: true, expiresAt: new Date(now + 11 * 3600_000 + 60_000).toISOString() },
      { machineId: "m2", name: "Tower", platform: "win32" as const, reachable: false, expiresAt: new Date(now + 60_000).toISOString() }] };
    expect(text(render({ macs: [macs[0]!, macs[3]!], paired }))).toEqual(["Connected machines", "Alex's MacBook Pro", "This Mac", "Not connected", "Connect",
      "build-box", "Connected · expires in 11 h", "Disconnect", "Tower", "Connected · expires in 1 min · offline", "Disconnect", "Other machines (1)", "Add machine"]);
    expect(text(render({ macs: [], paired: { ...paired, machines: [] } }))).toEqual(["Connected machines", "No machines yet.", "Add machine"]);
    const drawn = render({ macs: [macs[0]!], paired });
    expect([drawn.split("lucide-server").length - 1, drawn.split("lucide-laptop").length - 1]).toEqual([2, 1]);
    expect(render()).not.toContain("Add machine");
  });

  it("offers Connect for a paired computer that isn't connected here, and only while it is online", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onConnect = vi.fn(), node = document.body.appendChild(document.createElement("div")), root = createRoot(node);
    const machines = [{ machineId: "m1", name: "Tower", platform: "win32" as const, reachable: false, connected: false },
      { machineId: "m2", name: "build-box", platform: "linux" as const, reachable: true, connected: false }];
    try {
      await act(async () => root.render(createElement(TooltipProvider, { children: createElement(ConnectedMacs, { macs: [macs[0]!, macs[3]!], now, onConnect: () => {}, onDisconnect: () => {},
        paired: { machines, onAdd: () => {}, onConnect, onDisconnect: () => {} } }) })));
      const button = (name: string) => [...node.querySelectorAll("button")].find(item => (item.ariaLabel ?? item.textContent) === name)!;
      expect(node.textContent).not.toContain("build-box");
      await act(async () => button("Other machines (3)").click());
      expect(node.textContent).toMatch(/SpareNot connectedbuild-boxNot connectedConnectTowerNot connectedConnect/);
      expect(button("Connect Tower").getAttribute("aria-disabled")).toBe("true");
      await act(async () => { button("Connect Tower").click(); button("Connect build-box").click(); });
      expect(onConnect.mock.calls).toEqual([["m2"]]);
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); button("Connect Tower").focus(); });
      expect(document.body.textContent).toContain("Run zeros connect on that computer first.");
    } finally { act(() => root.unmount()); node.remove(); vi.unstubAllGlobals(); }
  });

  it("folds a machine's unconnected registrations into one row and marks online machines", async () => {
    const { groupMacMachines } = await import("../conversation/mac-machines");
    const air = "a".repeat(64), vm1 = "b".repeat(64), vm2 = "c".repeat(64);
    const registrations: ConnectedMac[] = [
      { deviceId: "stable", name: "Alex's MacBook Air", thisMac: true, state: "available", reachable: false, machineId: air, online: false },
      { deviceId: "dev", name: "Alex's MacBook Air", thisMac: false, state: "available", reachable: false, machineId: air, online: true },
      { deviceId: "legacy-air", name: "Alex's MacBook Air", thisMac: false, state: "available", reachable: false, machineId: null },
      { deviceId: "vm-a", name: "Apple Virtual Machine 1", thisMac: false, state: "available", reachable: false, machineId: vm1, online: true },
      { deviceId: "vm-b", name: "Apple Virtual Machine 1", thisMac: false, state: "available", reachable: false, machineId: vm2, online: false },
      { deviceId: "vm-b2", name: "Apple Virtual Machine 1", thisMac: false, state: "available", reachable: false, machineId: vm2, online: false },
      { deviceId: "vm-old", name: "Apple Virtual Machine 1", thisMac: false, state: "available", reachable: false },
      { deviceId: "mini", name: "Mini", thisMac: false, state: "active", reachable: true, online: true },
      { deviceId: "mini-old", name: "Mini", thisMac: false, state: "available", reachable: false },
    ];
    const { primary, other } = groupMacMachines(registrations);
    // This Mac speaks for its machine; its other unconnected installs, with or without a machine id, fold into it.
    expect(primary.map(row => [row.mac.deviceId, row.online, row.anotherApp])).toEqual([["stable", true, false], ["mini", true, false]]);
    // Same default name, different machine ids: separate machines. An id-less registration of a shared name stays apart.
    expect(other.map(row => [row.mac.deviceId, row.online])).toEqual([["vm-a", true], ["vm-b", false], ["vm-old", undefined]]);
    // An older control plane: no machine ids, so unconnected registrations fold by name and online is unknown.
    const legacy = groupMacMachines(registrations.map(({ machineId: _, online: __, ...mac }) => mac));
    expect([...legacy.primary, ...legacy.other].map(row => [row.mac.deviceId, row.online]))
      .toEqual([["stable", true], ["mini", true], ["vm-a", undefined]]);

    const html = render({ macs: registrations });
    expect(text(html)).toEqual(["Connected Macs", "Alex's MacBook Air", "This Mac", "Not connected", "Connect",
      "Mini", "Active", "Disconnect", "Other machines (3)"]);
    // The green dot is named for assistive technology, not only colored.
    expect(html.match(/<span data-mac-online=""[^>]*role="img" aria-label="Online"/g)).toHaveLength(2);
  });

  it("keeps every connected registration its own row, so Disconnect and sync act on exactly one", async () => {
    const { groupMacMachines } = await import("../conversation/mac-machines");
    const air = "a".repeat(64), studio = "d".repeat(64);
    const rows = (macs: ConnectedMac[]) => { const { primary, other } = groupMacMachines(macs); return [...primary, ...other].map(row => [row.mac.deviceId, row.anotherApp]); };
    // This Mac not connected while its Dev install is: This Mac offers Connect, Dev keeps its own Disconnect.
    const siblings: ConnectedMac[] = [
      { deviceId: "stable", name: "Alex's MacBook Air", thisMac: true, state: "available", reachable: false, machineId: air },
      { deviceId: "dev", name: "Alex's MacBook Air", thisMac: false, state: "connected", reachable: true, machineId: air, online: true },
    ];
    expect(rows(siblings)).toEqual([["stable", false], ["dev", true]]);
    const html = render({ macs: siblings, onSetWanted: () => {} });
    expect(text(html)).toEqual(["Connected Macs", "Alex's MacBook Air", "This Mac", "Not connected", "Connect",
      "Alex's MacBook Air", "Another Zeros app", "Connected · for 12 h", "Disconnect", "Sync to a local directory"]);
    expect(html).toContain('aria-label="Disconnect Alex&#x27;s MacBook Air (another zeros app)"');
    // Two connected installs on another Mac: each keeps its own sync switch and state.
    const twoApps: ConnectedMac[] = [
      { deviceId: "studio-stable", name: "Studio", thisMac: false, state: "active", reachable: true, machineId: studio, syncWanted: false },
      { deviceId: "studio-dev", name: "Studio", thisMac: false, state: "connected", reachable: true, machineId: studio, syncing: true, syncWanted: true },
    ];
    expect(rows(twoApps)).toEqual([["studio-stable", false], ["studio-dev", true]]);
    expect([...render({ macs: twoApps, onSetWanted: () => {} }).matchAll(/role="switch"[^>]*aria-label="([^"]*)"/g)].map(match => match[1]))
      .toEqual(["Sync to a local directory on Studio", "Sync to a local directory on Studio (another zeros app)"]);
    // Same name, one without a machine id (a mixed-version pair): both connected, two rows, never one shared action.
    const mixed: ConnectedMac[] = [
      { deviceId: "vm-new", name: "Apple Virtual Machine 1", thisMac: false, state: "connected", reachable: true, machineId: "b".repeat(64) },
      { deviceId: "vm-old", name: "Apple Virtual Machine 1", thisMac: false, state: "connected", reachable: true },
    ];
    expect(rows(mixed)).toEqual([["vm-new", false], ["vm-old", false]]);
    expect(rows(mixed.map(({ machineId: _, ...mac }) => mac))).toEqual([["vm-new", false], ["vm-old", false]]);
    // A connected row's dot is its own reachability, never Online beside "offline".
    const offline = render({ macs: [{ deviceId: "o", name: "Old", thisMac: false, state: "active", reachable: false, machineId: studio, online: true },
      { deviceId: "o2", name: "Old", thisMac: false, state: "available", reachable: false, machineId: studio, online: true }] });
    expect(text(offline)).toContain("Active · offline");
    expect(offline).not.toContain("data-mac-online");
  });

  it("puts a sync switch under each connected Mac (12.z): This Mac's status dot, path and menu; another Mac's switch is what that Mac wants", () => {
    const connected: ConnectedMac[] = [
      { deviceId: "d1", name: "Alex's MacBook Pro", thisMac: true, state: "connected", reachable: true },
      { deviceId: "d2", name: "Studio", thisMac: false, state: "connected", reachable: true, syncing: true, syncWanted: true },
      { deviceId: "d3", name: "Old Mini", thisMac: false, state: "active", reachable: false, syncWanted: false },
      { deviceId: "d4", name: "Spare", thisMac: false, state: "available", reachable: true },
    ];
    const handlers = { busy: false, onEnable: () => {}, onStop: () => {}, onChoose: () => {}, onOpenTerminal: () => {}, onReveal: () => {}, onCopyPath: () => {} };
    const html = (status: Parameters<typeof ConnectedMacs>[0]["sync"] extends infer S ? S extends { status: infer T } ? T : never : never, list = connected) =>
      render({ macs: list, now, sync: { ...handlers, status }, onSetWanted: () => {} });
    const switches = (markup: string) => [...markup.matchAll(/<button[^>]*role="switch"[^>]*>/g)].map(match => ({
      name: /aria-label="([^"]*)"/.exec(match[0])?.[1]?.replaceAll("&#x27;", "'"), checked: /aria-checked="true"/.test(match[0]), disabled: / disabled=""/.test(match[0]) }));
    // Off: This Mac's switch only, no status or path; the other connected Macs show theirs; an unconnected Mac none.
    const off = html(null);
    expect(switches(off)).toEqual([
      { name: "Sync to a local directory on Alex's MacBook Pro", checked: false, disabled: false },
      { name: "Sync to a local directory on Old Mini", checked: false, disabled: false },
      { name: "Sync to a local directory on Studio", checked: true, disabled: false },
    ]);
    expect(text(off)).toContain("Syncing");
    expect(off).not.toContain("data-sync-path");
    // On: the status line with its dot, then This Mac's folder and its menu.
    const folder = "/Users/alex/zeros/cloud-sync/zeros/w-19";
    for (const [status, words, dot] of [
      [{ workspaceId: "w", state: "in_sync", problems: 0, folder }, "In sync", "bg-green-text"],
      [{ workspaceId: "w", state: "syncing", files: 12, problems: 0, folder }, "Syncing (12 files)", "bg-fg3"],
      [{ workspaceId: "w", state: "paused", problems: 0, folder }, "Paused (workspace asleep)", "bg-fg3"],
      [{ workspaceId: "w", state: "error", reason: "too_many_bytes", problems: 0, folder }, "Error (more than 5 GB)", "bg-red-text"],
    ] as const) {
      const markup = html(status);
      expect(switches(markup)[0]).toMatchObject({ checked: true });
      expect(text(markup)).toEqual(expect.arrayContaining([words, "~/zeros/cloud-sync/zeros/w-19"]));
      expect(markup).toMatch(new RegExp(`data-sync-dot="[a-z_]+"[^>]*class="[^"]*${dot}`));
      expect(markup).toContain('aria-label="Sync folder actions"');
    }
    // A control plane without 12.z: only This Mac's switch is live.
    const older = html(null, connected.map(mac => { const { syncWanted: _, ...rest } = mac; return rest; }));
    expect(switches(older).map(item => item.disabled)).toEqual([false, true, true]);
    // This Mac not connected yet: no switch until it connects.
    expect(switches(html(null, [{ ...connected[0]!, state: "available" }]))).toEqual([]);
  });

  it("disables only the Mac whose change is being sent, and says when there is none", () => {
    const html = render({ busyDeviceId: "d2" });
    expect(html).toContain('aria-label="Disconnect Studio"');
    expect(html.match(/disabled=""/g)).toHaveLength(1);
    expect(text(render({ macs: [] }))).toEqual(["Connected Macs", "No Macs signed in to this account."]);
  });

  it("formats the time left in minutes under an hour and hours otherwise", () => {
    expect([formatExpiresIn(now + 30_000, now), formatExpiresIn(now + 45 * 60_000, now), formatExpiresIn(now + 12 * 3600_000, now), formatExpiresIn(now - 1, now)])
      .toEqual(["expires in 1 min", "expires in 45 min", "expires in 12 h", "expiring"]);
  });
});

describe("Connected Macs mapping", () => {
  it("marks This Mac by device id and maps active, connected and available from the wire", async () => {
    const { toConnectedMac } = await import("../conversation/use-workspace-macs");
    const base = { deviceId: "d1", name: "Studio", reachable: true };
    expect(toConnectedMac({ ...base, connected: true, active: true, expiresAt: null }, "d1")).toEqual({ ...base, thisMac: true, state: "active" });
    expect(toConnectedMac({ ...base, connected: true, active: false, expiresAt: "2026-11-10T16:00:00.000Z" }, "other"))
      .toEqual({ ...base, thisMac: false, state: "connected", expiresAt: Date.parse("2026-11-10T16:00:00.000Z") });
    expect(toConnectedMac({ ...base, connected: false, active: false, expiresAt: null }, null)).toMatchObject({ state: "available", thisMac: false });
    // Order 3's syncing flag, absent from older control planes.
    expect(toConnectedMac({ ...base, connected: true, active: false, expiresAt: null, syncing: true }, null)).toMatchObject({ syncing: true });
    expect(toConnectedMac({ ...base, connected: true, active: false, expiresAt: null, syncing: false }, null)).not.toHaveProperty("syncing");
    // 12.z: syncWanted only from a control plane that has it (false is kept: it is an answer).
    expect(toConnectedMac({ ...base, connected: true, active: false, expiresAt: null, syncWanted: false }, null)).toMatchObject({ syncWanted: false });
    expect(toConnectedMac({ ...base, connected: true, active: false, expiresAt: null }, null)).not.toHaveProperty("syncWanted");
    // mac-machines-v1: the machine and online state, absent from older control planes.
    expect(toConnectedMac({ ...base, connected: false, active: false, expiresAt: null, machineId: "a".repeat(64), online: false }, null))
      .toMatchObject({ machineId: "a".repeat(64), online: false });
    const older = toConnectedMac({ ...base, connected: false, active: false, expiresAt: null, machineId: null }, null);
    expect(older).not.toHaveProperty("machineId"); expect(older).not.toHaveProperty("online");
  });
});

describe("sync status words", () => {
  it("tells an unreachable running workspace from a sleeping one, and turns it into an error after repeated failures", async () => {
    const { workspaceSyncLabel } = await import("../../platform/workspace-sync");
    expect(workspaceSyncLabel({ workspaceId: "w", state: "paused", problems: 0 })).toBe("Paused (workspace asleep)");
    expect(workspaceSyncLabel({ workspaceId: "w", state: "paused", reason: "unreachable", problems: 0 })).toBe("Can't reach the workspace, retrying");
    expect(workspaceSyncLabel({ workspaceId: "w", state: "error", reason: "unreachable", problems: 0 })).toBe("Error (can't reach the workspace)");
  });
});
