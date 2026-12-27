import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../features/team/team-store", () => ({ getOrganizationStoreGeneration: () => 0, getTeamStoreState: () => ({ me: null }), subscribeOrganizationSnapshots: () => () => {},
  getActiveOrganizationIdSnapshot: () => null }));
import type { Workspace } from "../../platform/git";
import { cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { cloudV2Document, CloudV2WorkspaceSchema } from "../../platform/cloud-v2";
import { acceptCloudWorkspaceDocument } from "../cloud-workspace-catalog";
import { sidebarSectionLookup, workspacePinned } from "../cloud-workspace-creators";
import { localMainWorkspaceId } from "../local-main-workspace";
import { forgetPinnedWorkspaces, pinnedWorkspaceIds, resetPinnedWorkspacesForTests, setLocalWorkspacePinned, subscribePinnedWorkspaces } from "../pinned-workspaces";

const KEY = "zeros-sidebar-pinned-workspaces-v1";
let values: Map<string, string>;
let full: boolean;
const stored = () => JSON.parse(values.get(KEY) ?? "null") as unknown;
const reopen = (value?: unknown) => {
  if (value !== undefined) values.set(KEY, typeof value === "string" ? value : JSON.stringify(value));
  resetPinnedWorkspacesForTests();
};
beforeEach(() => {
  values = new Map();
  full = false;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { if (full) throw new Error("QuotaExceededError"); values.set(key, value); },
    removeItem: (key: string) => void values.delete(key),
  });
  resetPinnedWorkspacesForTests();
});

describe("Local pins", () => {
  it("survive a relaunch, and tell the sidebar only about real changes", () => {
    const listener = vi.fn();
    subscribePinnedWorkspaces(listener);
    expect(setLocalWorkspacePinned("ws_a", true)).toBe(true);
    const ids = pinnedWorkspaceIds();
    expect(setLocalWorkspacePinned("ws_a", true)).toBe(true);
    expect(pinnedWorkspaceIds()).toBe(ids);
    expect(listener).toHaveBeenCalledOnce();
    reopen();
    expect([...pinnedWorkspaceIds()]).toEqual(["ws_a"]);
    setLocalWorkspacePinned("ws_a", false);
    expect(stored()).toEqual([]);
  });

  it("drop with a deleted workspace, and leave the others", () => {
    for (const id of ["ws_a", "ws_b", "ws_c"]) setLocalWorkspacePinned(id, true);
    forgetPinnedWorkspaces(["ws_b", "ws_never_pinned"]);
    expect(stored()).toEqual(["ws_a", "ws_c"]);
  });

  it("ignore what a damaged setting holds, and stay bounded", () => {
    for (const damaged of ["{not json", { ws_a: true }, 7]) {
      reopen(damaged);
      expect(pinnedWorkspaceIds().size).toBe(0);
    }
    reopen(["ws_a", 1, null, "", "x".repeat(513), "ws_a", "ws_b"]);
    expect([...pinnedWorkspaceIds()]).toEqual(["ws_a", "ws_b"]);
    reopen(Array.from({ length: 300 }, (_, index) => `ws_${index}`));
    expect(pinnedWorkspaceIds().size).toBe(256);
    setLocalWorkspacePinned("ws_new", true);
    expect(pinnedWorkspaceIds().size).toBe(256);
    expect(pinnedWorkspaceIds().has("ws_new")).toBe(true);
  });

  it("stay as they were when the change can't be saved", () => {
    setLocalWorkspacePinned("ws_a", true);
    full = true;
    expect(setLocalWorkspacePinned("ws_b", true)).toBe(false);
    expect(setLocalWorkspacePinned("ws_a", false)).toBe(false);
    expect([...pinnedWorkspaceIds()]).toEqual(["ws_a"]);
  });
});

describe("which workspaces can be pinned, and which are", () => {
  const org = "11111111-1111-4111-8111-111111111111", me = "33333333-3333-4333-8333-333333333333";
  const id = (n: number) => `2222222${n}-2222-4222-8222-222222222222`;
  const doc = (n: number, extra: Record<string, unknown>) => cloudV2Document(CloudV2WorkspaceSchema.parse({ id: id(n), organizationId: org, creatorUserId: me, name: "w",
    repository: "acme/web", branch: "zeros/w", baseBranch: "main", state: "stopped", errorCode: null, archivedAt: null, createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z", version: 2, capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["codex"] }, ...extra }));
  const shared = { teamSharing: 1, createdByUserId: me, viewerRole: "creator", readOnly: false, canManage: true, following: false, followerIds: [], followerCount: 0 };
  const docs = [doc(1, { pinned: true }), doc(2, { pinned: false }), doc(3, {}), doc(4, { ...shared, pinned: true }), doc(5, { pinned: "yes" })];
  const cloud = (n: number) => { const key = cloudWorkspaceKey({ organizationId: org, workspaceId: id(n) }); return { id: key, path: key, placement: "cloud" } as Workspace; };
  const local = (wsId: string, extra: Partial<Workspace> = {}) => ({ id: wsId, path: `/repo/.zeros/${wsId}`, repoSlug: "web", ...extra }) as Workspace;

  it("offers Pin on this Mac's workspaces and on a cloud workspace whose server keeps pins, and nowhere else", () => {
    setLocalWorkspacePinned("ws_a", true);
    for (const document of docs) acceptCloudWorkspaceDocument(document);
    expect(workspacePinned(local("ws_a"))).toBe(true);
    expect(workspacePinned(local("ws_b"))).toBe(false);
    // An organization's older Local row is this Mac's too.
    expect(workspacePinned(local("ws_a", { organizationId: org }))).toBe(true);
    // Personal and shared cloud, an older server, and a malformed answer.
    expect([1, 2, 3, 4, 5].map(n => workspacePinned(cloud(n)))).toEqual([true, false, null, true, null]);
    expect(workspacePinned(cloud(9))).toBeNull();
    expect(workspacePinned(local("ws_a", { placement: "remote" }))).toBeNull();
    expect(workspacePinned(local(localMainWorkspaceId("web")))).toBeNull();
  });

  it("places each pin in Pinned, a cloud one by its server's word alone", () => {
    const sectionOf = sidebarSectionLookup(docs, me, new Set(["ws_a", cloud(2).id]));
    expect([local("ws_a"), local("ws_b"), ...[1, 2, 3, 4, 5].map(cloud)].map(sectionOf))
      .toEqual(["pinned", "mine", "pinned", "mine", "mine", "pinned", "mine"]);
  });
});
