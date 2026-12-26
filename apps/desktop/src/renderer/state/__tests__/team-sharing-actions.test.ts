import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const me = "33333333-3333-4333-8333-333333333333", alex = "44444444-4444-4444-8444-444444444444";
const api = vi.hoisted(() => ({ follow: vi.fn(), pin: vi.fn() }));
const catalog = vi.hoisted(() => ({ doc: null as Record<string, unknown> | null }));
vi.mock("../../platform/team-sharing", () => ({ setCloudWorkspaceFollowing: api.follow, setCloudWorkspacePinned: api.pin }));
vi.mock("../../platform/team-sharing-state", () => ({ myUserId: () => me }));
vi.mock("../cloud-workspace-catalog", () => ({
  cloudWorkspaceDocument: () => catalog.doc,
  acceptCloudWorkspaceDocument: (doc: Record<string, unknown>) => { catalog.doc = doc; },
}));
import type { Workspace } from "../../platform/git";
import { cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { pinnedWorkspaceIds, resetPinnedWorkspacesForTests } from "../pinned-workspaces";
import { setCloudWorkspaceSharingFlag, setWorkspacePinned } from "../team-sharing-actions";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const sharing = () => (catalog.doc!.sharing as { following: boolean; pinned: boolean; followerIds: string[]; followerCount: number });
beforeEach(() => {
  api.follow.mockReset(); api.pin.mockReset();
  catalog.doc = { id: target.workspaceId, sharing: { createdByUserId: alex, viewerRole: "member", readOnly: true, canManage: false, following: false, pinned: false, followerIds: [alex], followerCount: 1 } };
});

describe("Follow and Pin", () => {
  it("shows the change at once, with the viewer among the followers, and keeps the server's answer", async () => {
    let answer!: (value: boolean) => void;
    api.follow.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    const done = setCloudWorkspaceSharingFlag(target, "following", true);
    expect(sharing()).toMatchObject({ following: true, followerIds: [alex, me], followerCount: 2 });
    answer(true);
    await done;
    expect(api.follow).toHaveBeenCalledWith(target, true);
    expect(sharing().following).toBe(true);
  });

  it("puts it back when the request fails, unless a later toggle replaced it", async () => {
    api.pin.mockRejectedValueOnce(new Error("rate_limited"));
    await expect(setCloudWorkspaceSharingFlag(target, "pinned", true)).rejects.toThrow("rate_limited");
    expect(sharing().pinned).toBe(false);
    let failFirst!: (error: Error) => void;
    api.pin.mockReturnValueOnce(new Promise((_resolve, reject) => { failFirst = reject; })).mockResolvedValueOnce(false);
    const first = setCloudWorkspaceSharingFlag(target, "pinned", true);
    await setCloudWorkspaceSharingFlag(target, "pinned", false);
    failFirst(new Error("network"));
    await expect(first).rejects.toThrow("network");
    expect(sharing().pinned).toBe(false);
  });
});

describe("Pin on any workspace", () => {
  const cloud = { id: cloudWorkspaceKey(target), path: cloudWorkspaceKey(target), placement: "cloud" } as Workspace;
  const local = { id: "ws_local", path: "/repo/.zeros/a" } as Workspace;
  afterEach(() => { vi.unstubAllGlobals(); resetPinnedWorkspacesForTests(); });

  it("pins a cloud workspace nobody shares on its own document, at once, and puts a failure back", async () => {
    catalog.doc = { id: target.workspaceId, pinned: false };
    let answer!: (value: boolean) => void;
    api.pin.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const done = setWorkspacePinned(cloud, true);
    expect(catalog.doc).toEqual({ id: target.workspaceId, pinned: true });
    answer(true);
    await done;
    expect(api.pin).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target), true);
    expect(catalog.doc!.pinned).toBe(true);
    api.pin.mockRejectedValueOnce(new Error("offline"));
    await expect(setWorkspacePinned(cloud, false)).rejects.toThrow("offline");
    expect(catalog.doc!.pinned).toBe(true);
    expect(pinnedWorkspaceIds().size).toBe(0);
  });

  it("asks an older server, whose documents name no pin, for nothing", async () => {
    catalog.doc = { id: target.workspaceId };
    await expect(setWorkspacePinned(cloud, true)).rejects.toThrow();
    expect(api.pin).not.toHaveBeenCalled();
    expect(catalog.doc).toEqual({ id: target.workspaceId });
  });

  it("keeps a Local workspace's pin on this Mac, and says when it could not be saved", async () => {
    const values = new Map<string, string>();
    const setItem = vi.fn((key: string, value: string) => void values.set(key, value));
    vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem, removeItem: (key: string) => void values.delete(key) });
    resetPinnedWorkspacesForTests();
    await setWorkspacePinned(local, true);
    expect([...pinnedWorkspaceIds()]).toEqual(["ws_local"]);
    expect(api.pin).not.toHaveBeenCalled();
    setItem.mockImplementation(() => { throw new Error("QuotaExceededError"); });
    await expect(setWorkspacePinned(local, false)).rejects.toThrow();
    expect([...pinnedWorkspaceIds()]).toEqual(["ws_local"]);
  });
});
