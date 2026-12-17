import { describe, expect, it, vi } from "vitest";
import type { RuntimeClient } from "../../../platform/bridge/ws-client";
import type { SettingsNoticeWire } from "../../../platform/bridge/workspace-bridge";

vi.mock("../../../platform/bridge/workspace-bridge", () => ({
  bridgeSettingsNotices: vi.fn(),
  bridgeSettingsNoticeShown: vi.fn(),
  bridgeSettingsNoticeApply: vi.fn(),
  bridgeSettingsRead: vi.fn(),
  workspaceOp: vi.fn(),
}));
vi.mock("../use-settings", () => ({ primeSettingsLayer: vi.fn() }));
vi.mock("../../../platform/app", () => ({ revealInFinder: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: vi.fn() }));
import { restoreRemovedMcpServer, settingsNoticeToast, startSettingsNoticesSync, type SettingsNoticesDeps } from "../settings-notices";

const changeNotice: SettingsNoticeWire = {
  id: "n1",
  kind: "change-not-applied",
  file: "/Users/me/.zeros/settings.toml",
  fileLabel: "~/.zeros/settings.toml",
  setting: "scripts.setup",
  more: 0,
};
const keysNotice: SettingsNoticeWire = {
  id: "n2",
  kind: "mcp-keys-moved",
  file: "/Users/me/.zeros/settings.toml",
  fileLabel: "~/.zeros/settings.toml",
};

const movedNotice: SettingsNoticeWire = {
  id: "n3",
  kind: "mcp-servers-moved",
  file: "/Users/me/.zeros/settings.toml",
  fileLabel: "~/.zeros/settings.toml",
  count: 3,
};
const worktreeNotice: SettingsNoticeWire = {
  id: "n4",
  kind: "mcp-worktree-choices",
  file: "/Users/me/code/api",
  fileLabel: "~/code/api",
  servers: ["Linear", "Sentry"],
};
const removedNotice: SettingsNoticeWire = {
  id: "n5",
  kind: "mcp-server-removed",
  file: "/Users/me/code/api",
  fileLabel: "~/code/api",
  serverId: "srv-1",
  server: "Linear",
  restoreAs: "Linear-2",
};

describe("settings notice copy", () => {
  it("D66: names the setting Zeros could not apply, and offers its change", () => {
    expect(settingsNoticeToast(changeNotice)).toEqual({
      title: "Zeros’ change to scripts.setup wasn’t applied",
      description: "~/.zeros/settings.toml",
      actionLabel: "Use Zeros’ change",
    });
    expect(settingsNoticeToast({ ...changeNotice, setting: "env.API_KEY", more: 2 })?.title).toBe(
      "Zeros’ change to env.API_KEY and 2 more wasn’t applied",
    );
  });

  it("D68: names the file the keys can be deleted from", () => {
    expect(settingsNoticeToast(keysNotice)).toEqual({
      title: "Keys moved to secure storage",
      description: "You can delete them from settings.toml",
      actionLabel: "Show file",
    });
    expect(
      settingsNoticeToast({ ...keysNotice, file: "/repo/.zeros/settings.local.toml" })?.description,
    ).toBe("You can delete them from settings.local.toml");
  });

  it("D11: says how many servers moved to This computer, as the frame words it", () => {
    expect(settingsNoticeToast(movedNotice)).toEqual({ title: "Moved 3 servers from settings.toml to This computer", tone: "success" });
    expect(settingsNoticeToast({ ...movedNotice, count: 1 })?.title).toBe("Moved 1 server from settings.toml to This computer");
    expect(settingsNoticeToast({ ...movedNotice, count: 0 })).toBeNull();
  });

  it("D60: names the servers and the repository whose worktree-only choices now apply to all of it", () => {
    expect(settingsNoticeToast(worktreeNotice)).toEqual({
      title: "Worktree-only on/off choices now apply to the whole repository",
      description: "Linear and Sentry in api",
    });
    expect(settingsNoticeToast({ ...worktreeNotice, servers: ["A", "B", "C", "D"] })?.description).toBe("A, B and 2 more in api");
    expect(settingsNoticeToast({ ...worktreeNotice, servers: [] })).toBeNull();
  });

  it("D63: names the removed server and offers Undo", () => {
    expect(settingsNoticeToast(removedNotice)).toEqual({
      title: "Removed the moved Linear",
      description: "api already has a server named Linear",
      actionLabel: "Undo",
    });
    expect(settingsNoticeToast({ ...removedNotice, restoreAs: undefined })).toBeNull();
  });

  it("shows nothing for a kind this build does not know", () => {
    expect(settingsNoticeToast({ ...keysNotice, kind: "later" as never })).toBeNull();
  });
});

type Listener = (value: unknown) => void;

function fakeBridge(kind: "local" | "cloud" = "local") {
  const db = new Set<Listener>();
  const status = new Set<Listener>();
  const bridge = {
    status: "connected",
    executionIdentity: { kind },
    on: (type: string, listener: Listener) => {
      if (type === "DB_CHANGED") db.add(listener);
      return () => db.delete(listener);
    },
    onStatusChange: (listener: Listener) => {
      status.add(listener);
      return () => status.delete(listener);
    },
  };
  return {
    client: bridge as unknown as RuntimeClient,
    emit: (kinds: string[]) => db.forEach((listener) => listener({ type: "DB_CHANGED", kinds })),
    reconnect: () => status.forEach((listener) => listener("connected")),
  };
}

function deps(notices: SettingsNoticeWire[][]) {
  const toast = Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() });
  const queue = [...notices];
  const d = {
    list: vi.fn(async () => queue.shift() ?? []),
    shown: vi.fn(async () => undefined),
    apply: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
    reveal: vi.fn(async () => undefined),
    toast,
    native: () => true,
  };
  return d as typeof d & SettingsNoticesDeps;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("settings notices from the Local engine", () => {
  it("shows each notice once, as a lasting toast with its action, and records that it was shown", async () => {
    const bridge = fakeBridge();
    const d = deps([[changeNotice, keysNotice], [changeNotice]]);
    const stop = startSettingsNoticesSync(bridge.client, d);
    await flush();
    expect(d.toast).toHaveBeenCalledTimes(2);
    expect(d.toast).toHaveBeenCalledWith(
      "Zeros’ change to scripts.setup wasn’t applied",
      expect.objectContaining({ duration: Infinity, action: expect.objectContaining({ label: "Use Zeros’ change" }) }),
    );
    expect(d.shown.mock.calls.map((call) => (call as unknown[])[1])).toEqual(["n1", "n2"]);

    // A notice whose "shown" write was lost is not shown twice in this window.
    bridge.emit(["settingsNotices"]);
    await flush();
    expect(d.toast).toHaveBeenCalledTimes(2);
    stop();
  });

  it("applies Zeros’ change from its action, and reveals the file for moved keys", async () => {
    const bridge = fakeBridge();
    const d = deps([[changeNotice, keysNotice]]);
    const stop = startSettingsNoticesSync(bridge.client, d);
    await flush();
    const action = (n: number) => (d.toast.mock.calls[n] as unknown as [string, { action: { onClick: () => void } }])[1].action;
    action(0).onClick();
    await flush();
    expect(d.apply).toHaveBeenCalledWith(bridge.client, "n1");
    expect(d.toast.success).toHaveBeenCalledWith("Zeros’ change applied");
    action(1).onClick();
    expect(d.reveal).toHaveBeenCalledWith("/Users/me/.zeros/settings.toml");
    stop();
  });

  it("D11 and D60 only inform: a lasting toast with no action, shown once", async () => {
    const bridge = fakeBridge();
    const d = deps([[movedNotice, worktreeNotice], [movedNotice, worktreeNotice]]);
    const stop = startSettingsNoticesSync(bridge.client, d);
    await flush();
    // The move is done: a success toast, with its check (Cust-MCP-Page-states #5).
    expect(d.toast).toHaveBeenCalledTimes(1);
    expect(d.toast.success).toHaveBeenCalledExactlyOnceWith("Moved 3 servers from settings.toml to This computer", {
      id: "settings-notice-n3",
      duration: Infinity,
    });
    expect(d.toast).toHaveBeenCalledWith("Worktree-only on/off choices now apply to the whole repository", {
      id: "settings-notice-n4",
      description: "Linear and Sentry in api",
      duration: Infinity,
    });
    expect(d.shown.mock.calls.map((call) => (call as unknown[])[1])).toEqual(["n3", "n4"]);
    bridge.emit(["settingsNotices"]);
    await flush();
    expect(d.toast).toHaveBeenCalledTimes(1);
    expect(d.toast.success).toHaveBeenCalledTimes(1);
    stop();
  });

  it("D63: Undo restores the removed server under its new name, and reports a refusal", async () => {
    const bridge = fakeBridge();
    const d = deps([[removedNotice]]);
    const stop = startSettingsNoticesSync(bridge.client, d);
    await flush();
    const undo = () => (d.toast.mock.calls[0] as unknown as [string, { action: { label: string; onClick: () => void } }])[1].action;
    expect(undo().label).toBe("Undo");
    undo().onClick();
    await flush();
    expect(d.restore).toHaveBeenCalledWith(bridge.client, removedNotice);
    expect(d.toast.success).toHaveBeenCalledWith("Restored as Linear-2");
    d.restore.mockRejectedValueOnce(new Error("This MCP server was removed too long ago to restore."));
    undo().onClick();
    await flush();
    expect(d.toast.error).toHaveBeenCalledWith("Couldn’t restore Linear", {
      description: "This MCP server was removed too long ago to restore.",
    });
    stop();
  });

  it("reports a change that could not be applied", async () => {
    const bridge = fakeBridge();
    const d = deps([[changeNotice]]);
    d.apply.mockRejectedValueOnce(new Error("The settings file isn’t valid TOML. Fix it, then try again."));
    const stop = startSettingsNoticesSync(bridge.client, d);
    await flush();
    (d.toast.mock.calls[0] as unknown as [string, { action: { onClick: () => void } }])[1].action.onClick();
    await flush();
    expect(d.toast.error).toHaveBeenCalledWith("Couldn’t apply Zeros’ change", {
      description: "The settings file isn’t valid TOML. Fix it, then try again.",
    });
    stop();
  });

  it("reads again on a notices change or a reconnect, not on other changes", async () => {
    const bridge = fakeBridge();
    const d = deps([[], [keysNotice], []]);
    const stop = startSettingsNoticesSync(bridge.client, d);
    await flush();
    bridge.emit(["settings"]);
    await flush();
    expect(d.list).toHaveBeenCalledTimes(1);
    bridge.emit(["settingsNotices"]);
    await flush();
    expect(d.toast).toHaveBeenCalledTimes(1);
    bridge.reconnect();
    await flush();
    expect(d.list).toHaveBeenCalledTimes(3);
    stop();
  });

  it("never reads notices through a cloud connection; they wait for the Local engine", async () => {
    const bridge = fakeBridge("cloud");
    const d = deps([[keysNotice]]);
    const stop = startSettingsNoticesSync(bridge.client, d);
    bridge.emit(["settingsNotices"]);
    await flush();
    expect(d.list).not.toHaveBeenCalled();
    expect(d.toast).not.toHaveBeenCalled();
    stop();
  });

  it("stops listening when disposed", async () => {
    const bridge = fakeBridge();
    const d = deps([[], [keysNotice]]);
    const stop = startSettingsNoticesSync(bridge.client, d);
    await flush();
    stop();
    bridge.emit(["settingsNotices"]);
    await flush();
    expect(d.list).toHaveBeenCalledTimes(1);
  });
});

describe("D63 Undo through the Local engine", () => {
  it("restores by id under the offered name, then reads the repository layer again", async () => {
    const bridge = await import("../../../platform/bridge/workspace-bridge");
    const settings = await import("../use-settings");
    const read = { path: "/Users/me/code/api/.zeros/settings.local.toml", doc: {} };
    vi.mocked(bridge.bridgeSettingsRead).mockResolvedValueOnce(read as never);
    const client = { executionIdentity: { kind: "local" } } as unknown as RuntimeClient;
    await restoreRemovedMcpServer(client, removedNotice);
    expect(bridge.workspaceOp).toHaveBeenCalledWith(client, "mcp.restoreServer", { id: "srv-1", name: "Linear-2" });
    expect(bridge.bridgeSettingsRead).toHaveBeenCalledWith(client, "repo-local", "/Users/me/code/api");
    expect(settings.primeSettingsLayer).toHaveBeenCalledWith("repo-local", "/Users/me/code/api", read);
  });

  it("refuses through a cloud connection, without calling the engine", async () => {
    const bridge = await import("../../../platform/bridge/workspace-bridge");
    vi.mocked(bridge.workspaceOp).mockClear();
    const client = { executionIdentity: { kind: "cloud" } } as unknown as RuntimeClient;
    await expect(restoreRemovedMcpServer(client, removedNotice)).rejects.toThrow("Open a workspace on this computer, then try again.");
    expect(bridge.workspaceOp).not.toHaveBeenCalled();
  });
});
