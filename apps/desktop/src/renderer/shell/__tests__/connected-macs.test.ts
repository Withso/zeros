import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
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

  it("lists This Mac and connected Macs with their state and one action each, and the rest collapsed under Other machines", () => {
    // Connect is issued by that Mac itself, so only This Mac offers it.
    expect(text(render())).toEqual(["Connected Macs", "Alex's MacBook Pro", "This Mac", "Not connected", "Connect",
      "Old Mini", "Active · offline", "Disconnect", "Studio", "Connected · expires in 4 h", "Disconnect", "Other machines (1)"]);
    expect(render()).toContain('aria-expanded="false"');
  });

  it("merges one machine's registrations into one row, marks online machines, and targets every connected registration for Disconnect", async () => {
    const { groupMacMachines } = await import("../conversation/mac-machines");
    const air = "a".repeat(64), vm1 = "b".repeat(64), vm2 = "c".repeat(64);
    const registrations: ConnectedMac[] = [
      { deviceId: "stable", name: "Alex's MacBook Air", thisMac: true, state: "available", reachable: false, machineId: air, online: false },
      { deviceId: "dev", name: "Alex's MacBook Air", thisMac: false, state: "connected", reachable: true, machineId: air, online: true },
      { deviceId: "legacy-air", name: "Alex's MacBook Air", thisMac: false, state: "available", reachable: false, machineId: null },
      { deviceId: "vm-a", name: "Apple Virtual Machine 1", thisMac: false, state: "available", reachable: false, machineId: vm1, online: true },
      { deviceId: "vm-b", name: "Apple Virtual Machine 1", thisMac: false, state: "available", reachable: false, machineId: vm2, online: false },
      { deviceId: "vm-b2", name: "Apple Virtual Machine 1", thisMac: false, state: "available", reachable: false, machineId: vm2, online: false },
      { deviceId: "vm-old", name: "Apple Virtual Machine 1", thisMac: false, state: "available", reachable: false },
      { deviceId: "mini", name: "Mini", thisMac: false, state: "active", reachable: true, online: true },
      { deviceId: "mini-old", name: "Mini", thisMac: false, state: "available", reachable: false },
    ];
    const { primary, other } = groupMacMachines(registrations);
    // This Mac speaks for its machine; its other installs, with or without a machine id, fold into it.
    expect(primary.map(machine => [machine.mac.deviceId, machine.connectedIds, machine.online])).toEqual([
      ["stable", ["dev"], true], ["mini", ["mini"], true]]);
    // Same default name, different machine ids: separate machines. An id-less registration of a shared name stays apart.
    expect(other.map(machine => [machine.mac.deviceId, machine.online])).toEqual([
      ["vm-a", true], ["vm-b", false], ["vm-old", undefined]]);
    // An older control plane: no machine ids, so registrations merge by name and online is unknown.
    const legacy = groupMacMachines(registrations.map(({ machineId: _, online: __, ...mac }) => mac));
    expect([...legacy.primary, ...legacy.other].map(machine => [machine.mac.name, machine.online]))
      .toEqual([["Alex's MacBook Air", true], ["Mini", undefined], ["Apple Virtual Machine 1", undefined]]);

    const html = render({ macs: registrations });
    expect(text(html)).toEqual(["Connected Macs", "Alex's MacBook Air", "This Mac", "Not connected", "Connect",
      "Mini", "Active", "Disconnect", "Other machines (3)"]);
    // The green dot is named for assistive technology, not only colored.
    expect(html.match(/<span data-mac-online=""[^>]*role="img" aria-label="Online"/g)).toHaveLength(2);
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
