import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ reply: undefined as unknown, listener: undefined as undefined | ((payload: unknown) => void) }));
vi.mock("../runtime", async original => ({ ...await original<typeof import("../runtime")>(), isElectron: () => true,
  nativeInvoke: async () => state.reply,
  nativeListen: async (_event: string, listener: (payload: unknown) => void) => { state.listener = listener; return () => {}; } }));
import { archivedSyncCleanupMessage, resetWorkspaceSyncForTests, startWorkspaceSyncStatus, workspaceSyncStatusFor } from "../workspace-sync";

const ws = "11111111-1111-4111-8111-111111111111";
const status = { workspaceId: ws, state: "in_sync" as const, files: 0, problems: 0 };
beforeEach(() => { state.reply = undefined; state.listener = undefined; resetWorkspaceSyncForTests(); });

describe("this Mac's sync statuses in the renderer", () => {
  it("keeps delivering updates to an open item menu after the Mac details popup closes", async () => {
    const closePopup = startWorkspaceSyncStatus();
    const closeMenu = startWorkspaceSyncStatus();
    try {
      await vi.waitFor(() => expect(state.listener).toBeDefined());
      closePopup();
      state.listener!([{ ...status, folder: "/Users/fixture/replica" }]);
      expect(workspaceSyncStatusFor(ws)?.folder).toBe("/Users/fixture/replica");
    } finally { closePopup(); closeMenu(); }
    expect(workspaceSyncStatusFor(ws)).toBeNull();
  });

  it("does not overwrite a newer status event with a late initial snapshot or a stopped listener", async () => {
    let release!: (reply: unknown) => void;
    const pending = new Promise(resolve => { release = resolve; }); state.reply = pending;
    const stop = startWorkspaceSyncStatus();
    let stopNext = () => {};
    try {
      await vi.waitFor(() => expect(state.listener).toBeDefined());
      const firstListener = state.listener!, newer = { ...status, state: "paused" as const };
      firstListener([newer]); release([status]); await pending; await Promise.resolve(); await Promise.resolve();
      expect(workspaceSyncStatusFor(ws)).toEqual(newer);
      stop(); state.reply = [];
      stopNext = startWorkspaceSyncStatus();
      await vi.waitFor(() => expect(state.listener).not.toBe(firstListener));
      await Promise.resolve(); await Promise.resolve();
      firstListener([status]);
      expect(workspaceSyncStatusFor(ws)).toBeNull();
    } finally { stop(); stopNext(); }
  });

  it("accepts optional disk counts from main and discards malformed counts without hiding the status", async () => {
    const stop = startWorkspaceSyncStatus();
    await vi.waitFor(() => expect(state.listener).toBeDefined());
    await Promise.resolve(); await Promise.resolve();
    try {
      const storage = { storeId: "b".repeat(64), sharedGitBytes: 4096, folderBytes: 8192 };
      state.listener!([{ ...status, storage }]);
      expect(workspaceSyncStatusFor(ws)).toEqual({ ...status, storage });
      state.listener!([{ ...status, storage: { ...storage, folderBytes: -1 } }]);
      expect(workspaceSyncStatusFor(ws)).toEqual(status);
      state.listener!([status]);
      expect(workspaceSyncStatusFor(ws)).toEqual(status);
    } finally { stop(); }
  });

  it("treats a missing or malformed reply and event as no statuses", async () => {
    state.reply = null;
    const stop = startWorkspaceSyncStatus();
    await vi.waitFor(() => expect(state.listener).toBeDefined());
    await Promise.resolve(); await Promise.resolve();
    expect(workspaceSyncStatusFor(ws)).toBeNull();
    state.listener!(undefined);
    expect(workspaceSyncStatusFor(ws)).toBeNull();
    state.listener!({ not: "a list" });
    expect(workspaceSyncStatusFor(ws)).toBeNull();
    state.listener!([status]);
    expect(workspaceSyncStatusFor(ws)).toEqual(status);
    expect(workspaceSyncStatusFor(null)).toBeNull();
    stop();
  });
});

it("says plainly that sync stopped because this person no longer has access", async () => {
  const { workspaceSyncLabel } = await import("../workspace-sync");
  expect(workspaceSyncLabel({ workspaceId: "11111111-1111-4111-8111-111111111111", state: "error", reason: "access_revoked", problems: 0 })).toBe("Stopped: you no longer have access");
});

it("names the repository a workspace of several repositories' error came from", async () => {
  const { workspaceSyncLabel } = await import("../workspace-sync");
  const W = "11111111-1111-4111-8111-111111111111";
  expect(workspaceSyncLabel({ workspaceId: W, state: "error", reason: "too_many_files", repository: "api", problems: 0 })).toBe("Error (api: more than 200,000 files)");
  expect(workspaceSyncLabel({ workspaceId: W, state: "error", reason: "too_many_files", problems: 0 })).toBe("Error (more than 200,000 files)");
  expect(workspaceSyncLabel({ workspaceId: W, state: "error", reason: "repositories_changed", problems: 0 }))
    .toBe("Error (the workspace's repositories changed; choose another folder)");
});

it("describes successful and partial removal with the file counts", () => {
  expect(archivedSyncCleanupMessage({ removed: 2, kept: 0, failed: 1 })).toBe("Removed 2 synced files. Couldn't remove 1.");
  expect(archivedSyncCleanupMessage({ removed: 1, kept: 2 })).toBe("Removed 1 synced file. Kept 2 changed or older files.");
  expect(archivedSyncCleanupMessage({ removed: 0, kept: 1 })).toBe("Removed 0 synced files. Kept 1 changed or older file.");
});
