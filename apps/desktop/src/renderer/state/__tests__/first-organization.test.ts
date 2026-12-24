import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Me } from "../../features/team/control-plane";
import type { CloudWorkspaceCatalogSnapshot, CloudWorkspaceDocument } from "../../platform/cloud-workspaces";

const io = vi.hoisted(() => ({ list: vi.fn() }));
// Rendered once per look: what a store holds now is enough.
vi.mock("react", async original => ({ ...await original<typeof import("react")>(), useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get() }));
vi.mock("../../platform/cloud-workspaces", async original => ({
  ...await original<typeof import("../../platform/cloud-workspaces")>(), listCloudWorkspaceCatalogSnapshot: io.list,
}));
vi.mock("../../config/release-channel", async original => ({
  ...await original<typeof import("../../config/release-channel")>(), isFeatureEnabled: () => true,
}));
vi.mock("../../features/auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated", email: "ada@example.test", storedUser: null }) }));
vi.mock("../../features/team/control-plane", async original => ({
  ...await original<typeof import("../../features/team/control-plane")>(), CONTROL_PLANE_URL: "https://api.example.test",
}));
vi.mock("../../features/team/team-sync", () => ({ requestTeamResync: vi.fn() }));
const storage = new Map<string, string>();
(globalThis as { localStorage: unknown }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key), clear: () => storage.clear(), key: () => null, length: 0,
};
const page = new EventTarget();

const { cloudV2Document, CloudV2WorkspaceReplySchema } = await import("../../platform/cloud-v2");
const { acceptOrganizationSnapshot, clearTeamStore, subscribeOrganizationSnapshots } = await import("../../features/team/team-store");
const { setActiveOrganizationSelection, subscribeActiveTeam } = await import("../../features/team/active-team");
const { normalizeOrganizationSummary } = await import("../../features/team/organization-summary");
const { OrganizationSwitcher } = await import("../../features/team/organization-switcher");
const { clearCloudWorkspaceCatalog, refreshCloudWorkspaceCatalog, setCloudWorkspaceListsFailed, setCloudWorkspaceListsRead, subscribeCloudWorkspacesListed } = await import("../cloud-workspace-catalog");
const { useCloudListPending } = await import("../cloud-list-pending");
const { watchFirstOrganization } = await import("../first-organization");
const { upsertProject } = await import("../projects-store");
const { useWorkspaceStore } = await import("../store");

// Only now: some modules write their styles into a real document.
vi.stubGlobal("document", page);
const uuid = (digit: string) => `${digit.repeat(8)}-1111-4111-8111-111111111111`;
const me = uuid("a"), other = uuid("b"), names = { [uuid("1")]: "Personal", [uuid("2")]: "Acme", [uuid("3")]: "Beta" };
const [personal, acme, beta] = Object.keys(names) as [string, string, string];
function account(): Me {
  const organizations = Object.entries(names).map(([id, name]) => normalizeOrganizationSummary({ id, slug: name.toLowerCase(), name, role: "owner", isPersonal: id === personal, isDefault: id === personal,
    defaultTeamId: null, workspaceCapabilities: { local: id === personal, cloud: true }, teamCapabilities: { multiple: false, canCreate: false }, seat: "pro" }));
  return { user: { id: me, email: "ada@example.test", displayName: null, staffRole: null }, organizations, teams: organizations };
}
let made = 0;
const doc = (organizationId: string, updatedAt: string, more: object = {}): CloudWorkspaceDocument => cloudV2Document(CloudV2WorkspaceReplySchema.parse({ workspace: {
  id: `${(++made).toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`, organizationId, creatorUserId: me, name: "zeros", repository: "example/fixture", branch: "zeros/w",
  baseBranch: "main", state: "stopped", errorCode: null, createdAt: "2026-10-01T00:00:00Z", updatedAt: `2026-${updatedAt}T00:00:00Z`, version: 2,
  capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: [] }, ...more } }).workspace);

/** What the big area shows at this moment: the quiet placeholder, Home, or the page for a new workspace; and whose name the switcher has. */
const home = () => {
  let pending = false;
  renderToStaticMarkup(createElement(() => { pending = useCloudListPending(); return null; }));
  if (pending) return "waits";
  const switcher = renderToStaticMarkup(createElement(OrganizationSwitcher));
  return (useWorkspaceStore.getState().activePage === "dashboard" ? "Home, " : "New, ") + Object.values(names).filter(name => switcher.includes(name)).join("+");
};
let first: (snapshot: CloudWorkspaceCatalogSnapshot) => void, all: (snapshot: CloudWorkspaceCatalogSnapshot) => void, fail: (error: Error) => void;
let seen: string[], stops: (() => void)[];
const note = () => { const now = home(); if (seen.at(-1) !== now) seen.push(now); };
const signIn = () => { acceptOrganizationSnapshot(account()); note(); return refreshCloudWorkspaceCatalog(); };
const answer = (...workspaces: CloudWorkspaceDocument[]) => {
  first({ workspaces: workspaces.filter(row => row.organizationId === personal), catalogVersion: null, complete: true, organizationIds: [personal] });
  return () => all({ workspaces, catalogVersion: null, complete: true, organizationIds: [personal, acme, beta] });
};

beforeEach(() => {
  storage.clear();
  clearCloudWorkspaceCatalog();
  clearTeamStore({ resetSelection: true });
  setCloudWorkspaceListsRead(true);
  useWorkspaceStore.setState({ activePage: "workspace", lastWorkspaceFolder: null, activeChatId: null });
  io.list.mockReset().mockImplementation((_id, publish) => new Promise((resolve, reject) => { first = publish; all = resolve; fail = reject; }));
  seen = [];
  // As React does it: whoever listens looks again at once, before and after the choice itself.
  stops = [subscribeOrganizationSnapshots(note), subscribeCloudWorkspacesListed(note), subscribeActiveTeam(note), useWorkspaceStore.subscribe(note), watchFirstOrganization(),
    subscribeOrganizationSnapshots(note), subscribeCloudWorkspacesListed(note)];
});
afterEach(() => { for (const stop of stops) stop(); });

describe("an account's first sign-in on this computer", () => {
  it("opens Home in the organization that has the person's workspaces, and names it as soon as a page opens", async () => {
    const read = signIn();
    const rest = answer(doc(acme, "11-01"), doc(acme, "11-02"));
    expect(home()).toBe("waits");
    rest();
    await read;
    expect(seen).toEqual(["waits", "Home, Acme"]);
  });

  it("takes the one with their own work that changed last, not archived and not somebody else's", async () => {
    const read = signIn();
    answer(doc(acme, "11-01"), doc(beta, "11-03"), doc(acme, "11-08", { archivedAt: "2026-11-08T00:00:00Z" }), doc(acme, "11-09", { creatorUserId: other }), doc(acme, "11-07", { state: "deleted" }))();
    await read;
    expect(seen).toEqual(["waits", "Home, Beta"]);
  });

  it("opens Home in Personal for a workspace there, without waiting for the others", () => {
    void signIn();
    answer(doc(personal, "10-01"), doc(acme, "11-01"));
    expect(seen).toEqual(["waits", "Home, Personal"]);
  });

  it("stays in Personal with a project on this computer", async () => {
    upsertProject({ repoRoot: "/Users/ada/project" } as Parameters<typeof upsertProject>[0]);
    const read = signIn();
    answer(doc(acme, "11-01"))();
    await read;
    expect(seen.at(-1)).toBe("New, Personal");
  });

  it("opens the page for a new workspace in Personal when nobody has anything", async () => {
    const read = signIn();
    answer()();
    await read;
    expect(seen).toEqual(["waits", "New, Personal"]);
  });

  it("keeps a choice from before", async () => {
    acceptOrganizationSnapshot(account());
    setActiveOrganizationSelection(beta, false);
    clearTeamStore();
    clearCloudWorkspaceCatalog();
    const read = signIn();
    first({ workspaces: [], catalogVersion: null, complete: true, organizationIds: [beta] });
    all({ workspaces: [doc(acme, "11-01")], catalogVersion: null, complete: true, organizationIds: [personal, acme, beta] });
    await read;
    expect(seen.at(-1)).toBe("New, Beta");
  });

  it("keeps Personal for an account that signed out and in again", async () => {
    acceptOrganizationSnapshot(account());
    clearTeamStore({ resetSelection: true });
    const read = signIn();
    answer(doc(acme, "11-01"))();
    await read;
    expect(home()).toBe("New, Personal");
  });

  it("moves nothing for a choice that an older Zeros stored", async () => {
    setActiveOrganizationSelection(beta, false);
    const read = signIn();
    answer(doc(acme, "11-01"))();
    await read;
    expect(seen.join()).not.toContain("Acme");
  });

  it.each<[string, () => void, string]>([
    ["switched", () => setActiveOrganizationSelection(beta, false), "Beta"],
    ["switched there and back", () => { setActiveOrganizationSelection(beta, false); setActiveOrganizationSelection(personal, true); }, "Personal"],
    ["opened a page and came back", () => { useWorkspaceStore.setState({ activePage: "settings" }); useWorkspaceStore.setState({ activePage: "workspace" }); }, "Personal"],
    ["typed something", () => { page.dispatchEvent(new Event("input")); }, "Personal"],
  ])("moves nothing once the person %s", async (_, act, name) => {
    const read = signIn();
    const rest = answer(doc(acme, "11-01"));
    act();
    rest();
    await read;
    expect(home()).toBe("New, " + name);
    expect(seen.join()).not.toContain("Acme");
  });

  it("ends the wait in Personal when a list can't be read", async () => {
    const read = signIn();
    answer(doc(acme, "11-01"));
    fail(new Error("offline"));
    await expect(read).rejects.toThrow("offline");
    expect(home()).toBe("waits");
    setCloudWorkspaceListsFailed(true);
    expect(seen).toEqual(["waits", "New, Personal"]);
    // A later read doesn't move it either.
    const again = refreshCloudWorkspaceCatalog();
    answer(doc(acme, "11-01"))();
    await again;
    expect(home()).toBe("New, Personal");
  });
});
