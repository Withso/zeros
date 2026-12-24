import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspaces";

type Snapshot = import("../../platform/cloud-workspaces").CloudWorkspaceCatalogSnapshot;
const io = vi.hoisted(() => ({
  list: vi.fn(),
  auth: "authenticated" as string,
  cloud: true,
  owner: null as string | null,
  context: { organization: null as unknown, accountSnapshotConfirmed: true, accountSnapshotStatus: "ready", accountSnapshotError: null as string | null },
}));
vi.mock("../../platform/cloud-workspaces", async original => ({
  ...await original<typeof import("../../platform/cloud-workspaces")>(), listCloudWorkspaceCatalogSnapshot: io.list,
}));
vi.mock("../../config/release-channel", async original => ({
  ...await original<typeof import("../../config/release-channel")>(), isFeatureEnabled: () => io.cloud,
}));
vi.mock("../../features/auth/use-auth", () => ({ useAuth: () => ({ status: io.auth }) }));
vi.mock("../../features/team/control-plane", async original => ({
  ...await original<typeof import("../../features/team/control-plane")>(), CONTROL_PLANE_URL: "https://api.example.test",
}));
vi.mock("../../features/team/team-store", async original => ({
  ...await original<typeof import("../../features/team/team-store")>(),
  getActiveCloudOrganizationIdSnapshot: () => io.owner, useActiveOrganizationContext: () => io.context,
}));
import { cloudV2Document, CloudV2WorkspaceReplySchema } from "../../platform/cloud-v2";
import {
  acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog, cloudWorkspaceCatalogConfirmed, cloudWorkspacesListed, getCloudWorkspaceDocuments,
  refreshCloudWorkspaceCatalog, setCloudWorkspaceListsRead, subscribeCloudWorkspaceRefresh, subscribeCloudWorkspacesListed,
} from "../cloud-workspace-catalog";
import { useCloudListPending } from "../cloud-list-pending";

const [personal, team] = [1, 2].map(index => `${index}`.repeat(8) + "-1111-4111-8111-111111111111") as [string, string];
const doc = (organizationId: string, number = 1, version = 1): CloudWorkspaceDocument => ({ ...cloudV2Document(CloudV2WorkspaceReplySchema.parse({ workspace: {
  id: `${number}`.repeat(8) + organizationId.slice(8), organizationId, creatorUserId: personal, name: "zeros", repository: "example/fixture", branch: "zeros/w",
  baseBranch: "main", state: "stopped", errorCode: null, createdAt: "2026-10-21T00:00:00Z", updatedAt: "2026-10-21T00:00:00Z", version: 2,
  capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: [] } } }).workspace), version });
const shown = () => getCloudWorkspaceDocuments().map(row => row.organizationId);
const pending = () => {
  let value: boolean | undefined;
  renderToStaticMarkup(createElement(() => { value = useCloudListPending(); return null; }));
  return value;
};
let first: (snapshot: Snapshot) => void, all: (snapshot: Snapshot) => void, fail: (error: Error) => void;

beforeEach(() => {
  clearCloudWorkspaceCatalog();
  setCloudWorkspaceListsRead(true);
  io.auth = "authenticated"; io.cloud = true; io.owner = team;
  io.context = { organization: { id: team, workspaceCapabilities: { cloud: true } }, accountSnapshotConfirmed: true, accountSnapshotStatus: "ready", accountSnapshotError: null };
  io.list.mockReset().mockImplementation((_id, publish) => new Promise((resolve, reject) => { first = publish; all = resolve; fail = reject; }));
});
const onScreen = (workspaces = [doc(team)]): Snapshot => ({ workspaces, catalogVersion: null, complete: true, organizationIds: [team] });
const whole = (workspaces = [doc(personal), doc(team)]): Snapshot => ({ workspaces, catalogVersion: null, complete: true, organizationIds: [personal, team] });

describe("the Cloud list of the organization on screen", () => {
  it("shows before the others answered, without confirming the whole list", async () => {
    const refreshed = vi.fn(), listed = vi.fn();
    const stops = [subscribeCloudWorkspaceRefresh(refreshed), subscribeCloudWorkspacesListed(listed)];
    const read = refreshCloudWorkspaceCatalog();
    first(onScreen());
    expect(shown()).toEqual([team]);
    expect([cloudWorkspacesListed(team), cloudWorkspacesListed(personal), cloudWorkspaceCatalogConfirmed()]).toEqual([true, false, false]);
    expect(listed).toHaveBeenCalledOnce();
    // Others read again once, after the whole list.
    expect(refreshed).not.toHaveBeenCalled();
    all(whole());
    await read;
    expect(shown()).toEqual([personal, team]);
    expect([cloudWorkspacesListed(personal), cloudWorkspaceCatalogConfirmed()]).toEqual([true, true]);
    expect(refreshed).toHaveBeenCalledOnce();
    stops.forEach(stop => stop());
  });

  it("stays when another organization's list fails", async () => {
    const read = refreshCloudWorkspaceCatalog();
    first(onScreen());
    fail(new Error("offline"));
    await expect(read).rejects.toThrow("offline");
    expect(shown()).toEqual([team]);
    expect([cloudWorkspacesListed(team), cloudWorkspacesListed(personal), cloudWorkspaceCatalogConfirmed()]).toEqual([true, false, false]);
  });

  it("keeps workspaces created before and after it, while the others are read", async () => {
    const read = refreshCloudWorkspaceCatalog();
    acceptCloudWorkspaceDocument(doc(team, 3));
    first(onScreen());
    acceptCloudWorkspaceDocument(doc(team, 4));
    acceptCloudWorkspaceDocument(doc(team, 1, 5));
    all(whole());
    await read;
    expect(getCloudWorkspaceDocuments().map(row => [row.id[0], row.version]).sort()).toEqual([["1", 1], ["1", 5], ["3", 1], ["4", 1]]);
  });

  it("keeps each workspace's place when one of them changed", async () => {
    const order = () => getCloudWorkspaceDocuments().map(row => `${row.id[0]}v${row.version}`).join(" "), seen: string[] = [];
    for (const version of [1, 2, 2]) {
      const mine = [doc(team, 5, version), doc(team, 6), doc(team, 7)];
      const read = refreshCloudWorkspaceCatalog();
      first(onScreen(mine));
      seen.push(order());
      all(whole([doc(personal), ...mine]));
      await read;
      seen.push(order());
    }
    expect(seen).toEqual(["5v1 6v1 7v1", "1v1 5v1 6v1 7v1", "1v1 5v2 6v1 7v1", "1v1 5v2 6v1 7v1", "1v1 5v2 6v1 7v1", "1v1 5v2 6v1 7v1"]);
  });

  it("belongs to the account that asked", async () => {
    const read = refreshCloudWorkspaceCatalog();
    clearCloudWorkspaceCatalog();
    first(onScreen());
    all(whole());
    await read;
    expect(shown()).toEqual([]);
    expect(cloudWorkspacesListed(team)).toBe(false);
  });
});

describe("whether Cloud workspaces are still unknown", () => {
  it("lasts until that list was read, also when it is empty", async () => {
    expect(pending()).toBe(true);
    const read = refreshCloudWorkspaceCatalog();
    expect(pending()).toBe(true);
    first(onScreen([]));
    expect(pending()).toBe(false);
    io.owner = personal;
    expect(pending()).toBe(true);
    all(whole([]));
    await read;
    expect(pending()).toBe(false);
  });

  it("lasts while the read fails and ends with a later one", async () => {
    const failed = refreshCloudWorkspaceCatalog();
    fail(new Error("offline"));
    await expect(failed).rejects.toThrow("offline");
    expect(pending()).toBe(true);
    const read = refreshCloudWorkspaceCatalog([team]);
    all(onScreen([]));
    await read;
    expect(pending()).toBe(false);
  });

  it("doesn't last at a start without network, when the organization's name comes from this computer", () => {
    io.context = { ...io.context, accountSnapshotConfirmed: false, accountSnapshotStatus: "loading" };
    expect(pending()).toBe(true);
    io.context = { ...io.context, accountSnapshotStatus: "error", accountSnapshotError: "Couldn't reach the organization service" };
    expect(pending()).toBe(false);
  });

  it("lasts from the first moment after a sign-in, before the token is here", () => {
    io.auth = "loading"; io.owner = null;
    io.context = { organization: null, accountSnapshotConfirmed: false, accountSnapshotStatus: "idle", accountSnapshotError: null };
    expect(pending()).toBe(true);
  });

  it("lasts while the account is read for the first time, not after that failed", () => {
    io.owner = null;
    io.context = { organization: null, accountSnapshotConfirmed: false, accountSnapshotStatus: "loading", accountSnapshotError: null };
    expect(pending()).toBe(true);
    io.context = { ...io.context, accountSnapshotStatus: "error", accountSnapshotError: "Couldn't reach the organization service" };
    expect(pending()).toBe(false);
    io.context = { ...io.context, accountSnapshotStatus: "loading" };
    expect(pending()).toBe(false);
  });

  it("never holds where no Cloud list is read", () => {
    io.auth = "unauthenticated";
    expect(pending()).toBe(false);
    io.auth = "authenticated"; io.cloud = false;
    expect(pending()).toBe(false);
    io.cloud = true; io.context.organization = { id: team, workspaceCapabilities: { cloud: false } };
    expect(pending()).toBe(false);
    io.context.organization = { id: team, workspaceCapabilities: { cloud: true } };
    setCloudWorkspaceListsRead(false);
    expect(pending()).toBe(false);
  });
});
