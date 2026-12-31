// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { Project } from "../projects-store";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", H = 3_600_000;
const web = { id: "p1", name: "web", repoSlug: "web", repoRoot: "/r/web", originUrl: "https://github.com/acme/web" } as Project;
const h = vi.hoisted(() => ({
  live: [] as object[], archived: [] as object[], cost: false,
  view: "board" as "board" | "list", repo: null as string | null, by: "anyone", rows: [] as object[], machines: [] as object[], turn: null as string | null, unread: false, status: null as "yes" | "not-connected" | null,
  organization: "acme" as string | null, open: vi.fn(), openHere: vi.fn(), changes: vi.fn(), remote: vi.fn(), archive: vi.fn(),
}));
vi.mock("../use-projects", () => ({
  useArchivedWorkspaces: () => ({ workspaces: h.archived, localComplete: true, cloudComplete: true, loading: false, error: null, refresh() {} }),
  useLiveWorkspaces: () => ({ workspaces: h.live, loading: false }), notifyWorkspacesChanged() {}, commitWorkspaceArchived() {},
}));
vi.mock("../use-organization-projects", () => ({ useOrganizationProjects: () => ({ projects: [web] }) }));
vi.mock("../use-folder-workspaces", () => ({ useFolderWorkspaces: (workspaces: unknown[]) => workspaces }));
vi.mock("../store", async original => ({ ...await original<object>(), useActivePage: () => "dashboard", useChats: () => [] }));
vi.mock("../../features/remote-hosts/remote-workspaces-sync", async original => ({ ...await original<object>(), useRemoteMachines: () => h.machines }));
vi.mock("../../features/remote-hosts/machine-workspaces", () => ({ useMachineWorkspaceList: () => ({ accountId: "me", organizationId: h.organization, rows: h.rows, onOpen() {} }) }));
vi.mock("../../features/remote-hosts/open-remote-workspace", () => ({ openRemoteWorkspace: h.open }));
vi.mock("../../features/remote-hosts/remote-activity", () => ({ useRemoteActivity: () => h.turn }));
vi.mock("../../features/agent/chat-unread", async original => ({ ...await original<object>(), useRemoteWorkspaceUnread: () => h.unread }));
vi.mock("../../features/team/team-store", async original => ({
  ...await original<object>(), getActiveOrganizationIdSnapshot: () => h.organization, useActiveOrganizationContext: () => ({ organization: { id: h.organization ?? "local-personal", name: "Acme", isPersonal: !h.organization }, accountSnapshotConfirmed: true, accountSnapshotStatus: "ready" }),
}));
vi.mock("../../features/auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated" }) }));
vi.mock("../../features/settings/experimental-features", async original => ({ ...await original<object>(), useExperimentalFeature: () => [false] }));
vi.mock("../../shell/pr/use-workspace-has-changes", () => ({ useWorkspaceHasChanges: (workspace: unknown, active: boolean) => { h.changes(workspace, active); return undefined; } }));
vi.mock("../../features/repositories/use-repository-remote", () => ({ useRepositoryRemote: (_root: string, _url: string, active: boolean) => { h.remote(active); return { remoteUrl: null }; } }));
vi.mock("../use-warm-workspace-history", () => ({ useWarmWorkspaceHistory: () => vi.fn() }));
vi.mock("../use-open-workspace", () => ({ useOpenWorkspace: () => h.openHere }));
vi.mock("../archive-actions", () => ({ restoreWorkspaceWithFeedback() {}, useArchiveWorkspace: () => h.archive }));
vi.mock("../../shell/add-project-provider", () => ({ useOptionalAddProject: () => null }));
vi.mock("../../features/dashboard/preferences", async original => ({
  ...await original<object>(), useDashboardRepoFilter: () => h.repo, useDashboardByState: () => [h.by, () => {}],
  useDashboardPreferences: () => ({ view: h.view, archive: h.archived.length ? "all" : "active", sort: "activity", display: { repository: true, repositoryIcon: true, lineChanges: true, cost: h.cost, owner: true, lastActive: true } }),
}));
vi.mock("../use-remote-change", async original => ({ ...await original<object>(), useRemoteChange: (_path: string, change: string) => change === "workspace.setStatus" ? h.status : null }));
vi.mock("../use-document-active", () => ({ useDocumentActive: () => true }));
vi.mock("../../platform/team-sharing-state", async original => ({ ...await original<object>(), useMyUserId: () => "me", useSharingOrganization: () => true }));
vi.mock("../organization-roster", () => ({ memberName: (_: unknown, id: string) => id === "sam" ? "Sam" : "A teammate", useOrganizationRoster: () => [] }));
vi.mock("../../features/dashboard/dashboard-toolbar", () => ({ DashboardToolbar: () => null, DashboardViewToggle: () => null }));

import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog, getCloudWorkspaceRows } from "../cloud-workspace-catalog";
import { DashboardPage } from "../../features/dashboard/dashboard-page";
import { dashboardMachineRow, dashboardRowBuilder, filterDashboardRows } from "../../features/dashboard/dashboard-model";
import { TooltipProvider } from "../../shared/ui/primitives";
import { machineRows } from "../../shell/sidebar-machine-workspace";

const key = (n: number) => remoteWorkspaceKey({ hostId: HOST, workspaceId: `22222222-2222-4222-8222-${String(n).padStart(12, "0")}` });
const row = (n: number, more: object = {}) => ({
  key: key(n), pairing: "a", label: "boston", branch: "zeros/fix-login", status: "in-review", ownerId: "me", updatedAt: Date.now() - 2 * H, mayShare: false, github: "acme/web", repository: { key: "r", name: "web-there" }, ...more,
});
const machine = { hostId: HOST, pairing: "a", name: "studio", connected: true };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  vi.clearAllMocks();
  Object.assign(h, { live: [], archived: [], cost: false, organization: "acme", view: "board", repo: null, by: "anyone", turn: null, unread: false, status: null, machines: [machine], rows: [row(1)] });
});

async function show() {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); });
  await act(async () => root.render(createElement(TooltipProvider, { children: createElement(DashboardPage) })));
  return {
    host, cards: () => [...host.querySelectorAll<HTMLElement>("[data-dashboard-workspace]")],
    column: (name: string) => host.querySelector(`[aria-label="${name} workspaces"]`)!,
  };
}

it("puts a computer's workspace into the column of its own status, with its project, its computer and nothing it can't do yet", async () => {
  const { cards, column } = await show(), [card] = cards();
  expect([cards().length, column("In review").contains(card!), column("In progress").textContent]).toEqual([1, true, "In progress0"]);
  expect(card!.textContent).toContain("bostonweb");
  expect(card!.textContent).toContain("You2h");
  expect(card!.querySelector(".lucide-server")?.getAttribute("aria-label")).toBe("studio");
  // No action, and nothing asked of the Git here or there.
  expect(card!.querySelectorAll("button")).toHaveLength(0);
  expect([h.changes.mock.calls.every(call => call[0] === null && !call[1]), h.remote.mock.calls.every(([active]) => !active)]).toEqual([true, true]);
  act(() => card!.click());
  expect([h.open.mock.calls, h.openHere.mock.calls]).toEqual([[[key(1)]], []]);
});

it("shows a personal computer's workspaces to a person without an organization here", async () => {
  h.organization = null;
  expect((await show()).cards()).toHaveLength(1);
});

it("lists it with the same marks, and offers no Archive", async () => {
  Object.assign(h, { view: "list", turn: "working", rows: [row(1, { ownerId: "sam" })], machines: [{ ...machine, connected: false }] });
  const { host, cards } = await show();
  expect(cards()).toHaveLength(1);
  expect(host.querySelector(".lucide-server")?.getAttribute("aria-label")).toBe("studio · Offline");
  expect(host.querySelector("[data-dashboard-agent-status]")?.getAttribute("aria-label")).toBe("Working");
  expect(host.querySelector('[aria-label="Owner: Sam"]')).toBeTruthy();
  expect(host.querySelector('[aria-label^="Archive"]')).toBeNull();
});

it.each(["board", "list"] as const)("rests its loader on the %s while Zeros isn't in front", async view => {
  Object.assign(h, { view, turn: "working" });
  let front = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => front);
  Element.prototype.checkVisibility ??= () => true;
  Element.prototype.getAnimations ??= () => [];
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const frames = vi.spyOn(window, "requestAnimationFrame");
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const come = (to: boolean) => act(async () => { front = to; window.dispatchEvent(new Event(to ? "focus" : "blur")); });
  /** Whether anything still asks for frames, once what was running has had its turn. */
  const moves = async () => {
    await new Promise(done => { setTimeout(done, 40); });
    frames.mockClear();
    await new Promise(done => { setTimeout(done, 60); });
    return frames.mock.calls.length > 0;
  };
  const { host } = await show();
  expect(host.querySelector("[data-dashboard-agent-status] [data-zeros-loader]")).not.toBeNull();
  expect(await moves()).toBe(true);
  await come(false); expect(await moves()).toBe(false);
  await come(true); expect(await moves()).toBe(true);
});

it("can be picked up on the board exactly when that computer takes a status", async () => {
  Object.assign(HTMLElement.prototype, { setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false });
  const lifts = async (status: typeof h.status, view: typeof h.view = "board") => {
    Object.assign(h, { status, view });
    const [card] = (await show()).cards();
    const fire = (type: string, clientX: number) => act(async () => {
      card!.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX }), { pointerId: 1, pointerType: "mouse" }));
      await new Promise(done => requestAnimationFrame(done));
    });
    await fire("pointerdown", 0);
    await fire("pointermove", 20);
    const lifted = document.querySelectorAll("[data-dashboard-lifted]").length;
    await fire("pointercancel", 20);
    return lifted;
  };
  expect([await lifts("yes"), await lifts("not-connected"), await lifts(null), await lifts("yes", "list")]).toEqual([1, 0, 0, 0]);
  expect(document.querySelector("[data-dashboard-lifted]")).toBeNull();
});

it("shows what waits for this person there, and what is done", async () => {
  h.turn = "input";
  expect((await show()).host.querySelector("[data-dashboard-agent-status]")?.getAttribute("aria-label")).toBe("Needs input");
  Object.assign(h, { turn: null, unread: true });
  expect((await show()).host.querySelector("[data-dashboard-agent-status]")?.getAttribute("aria-label")).toBe("Done");
});

it("follows the project's tab and the person chosen under By", async () => {
  h.rows = [row(1), row(2, { github: null, ownerId: "sam" })];
  const shown = async (change: object) => { Object.assign(h, { repo: null, by: "anyone" }, change); return (await show()).cards().map(card => card.dataset.dashboardWorkspace); };
  expect(new Set(await shown({}))).toEqual(new Set([key(1), key(2)]));
  expect(await shown({ repo: "web" })).toEqual([key(1)]);
  expect(await shown({ by: "me" })).toEqual([key(1)]);
  expect(await shown({ by: "user:sam" })).toEqual([key(2)]);
});

it("is found by its name, its project and its computer, and not by the letters of its key", () => {
  const toRow = dashboardRowBuilder([web], [], new Map());
  const rows = machineRows({ accountId: "me", organizationId: "acme", rows: [row(1)] as never, onOpen() {} }, [machine], "me", "acme", [web]).map(found => dashboardMachineRow(found, toRow, [web]));
  const found = (query: string) => filterDashboardRows(rows, null, query, "activity").length;
  expect(["boston", "web", "studio", "fix-login"].map(found)).toEqual([1, 1, 1, 1]);
  expect(["aaaaaaaa", "remote", "2222"].map(found)).toEqual([0, 0, 0]);
});

it.each(["list", "board"] as const)("shows reported Cloud costs on the %s alongside Local and remote dashes", async view => {
  const organizationId = "11111111-1111-4111-8111-111111111111";
  const cloud = (n: number, status: "stopped" | "archived" | "ready", totalUsd?: number) =>
    acceptCloudWorkspaceDocument({
      id: `22222222-2222-4222-8222-22222222222${n}`, organizationId, teamId: organizationId, createdBy: organizationId,
      name: `cloud-${n}`, placement: "cloud", status, version: 1, error: null,
      createdAt: "2026-09-26T00:00:00Z", updatedAt: "2026-09-26T00:00:00Z", deletedAt: null,
      capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null },
      repository: { forge: "github.com", owner: "example", name: "web", revision: "refs/heads/main" },
      generation: { number: 1, architecture: "x86_64", resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 }, observedState: status === "ready" ? "running" : "stopped", lastObservedAt: null },
      ...(totalUsd === undefined ? {} : { agentCost: { totalUsd, estimated: n === 1 } }),
    });
  onTestFinished(clearCloudWorkspaceCatalog);
  cloud(1, "stopped", 1.23);
  cloud(2, "archived", 0.001);
  cloud(3, "ready");
  const rows = getCloudWorkspaceRows();
  const local = { ...rows[0], id: "local", path: "/r/local", placement: "local", branch: "local" };
  Object.assign(h, { view, organization: organizationId, cost: true,
    live: [...rows.filter(w => !w.archivedAt), local], archived: rows.filter(w => w.archivedAt) });
  const { cards } = await show();
  const workspace = (id: string) => cards().find(el => el.dataset.dashboardWorkspace === id)!;
  const cloudId = (n: number) => rows.find(w => w.branch === `cloud-${n}`)!.id;
  expect(workspace(cloudId(1)).textContent).toContain("$1.23");
  expect(workspace(cloudId(2)).textContent).toContain("<$0.01");
  for (const id of [cloudId(3), "local", key(1)])
    expect(workspace(id).querySelector('[aria-label="Cost unavailable"]')?.textContent).toBe("—");
  await act(async () => cloud(3, "ready", 0));
  expect(workspace(cloudId(3)).textContent).toContain("$0.00");
});
