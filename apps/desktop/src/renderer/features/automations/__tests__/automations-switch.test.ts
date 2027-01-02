// @vitest-environment jsdom
// The whole feature stands behind one internal switch: off, nothing in the window shows it and nothing is asked.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const io = vi.hoisted(() => ({ asked: [] as string[], staff: "developer" as string | null, menu: null as null | { sections: { items: { key: string; label: string; count?: number }[]; applied: boolean; onToggleHidden(key: string, hidden: boolean): void } } }));
const say = vi.hoisted(() => (message: unknown) => { io.asked.push(JSON.stringify(message)); });
vi.mock("../../../platform/bridge/active-bridge", async original => ({ ...await original<object>(), getActiveBridge: () => ({
  status: "connected", executionIdentity: { kind: "local", sidecar: "active" }, on: () => () => {},
  request: async (message: unknown) => { say(message); return { type: "WORKSPACE_RESPONSE", result: {} }; },
}) }));
vi.mock("../../../platform/runtime", async original => ({ ...await original<object>(), isElectron: () => true,
  nativeInvoke: async (command: string, args: unknown) => { say([command, args]); return null; } }));
vi.mock("../../team/team-store", async original => {
  const team = () => ({ me: { user: { id: "22222222-2222-4222-8222-222222222222", email: "sam@example.test", displayName: "Sam", staffRole: io.staff }, organizations: [], teams: [] }, status: "ready", error: null });
  return { ...await original<object>(), getTeamStoreState: team, useTeams: () => ({ ...team(), reload: async () => null }),
    useActiveOrganizationContext: () => ({ organization: null, accountSnapshotConfirmed: true, accountSnapshotStatus: "ready" }) };
});
vi.mock("../../agent/sessions-hooks", async original => ({ ...await original<object>(), useAgentSessions: () => ({ hydrateChat: async () => {} }) }));
vi.mock("../../../shell/add-project-provider", async original => ({ ...await original<object>(), useAddProject: () => ({}) }));
vi.mock("../../auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated", user: null, userId: "22222222-2222-4222-8222-222222222222" }) }));
vi.mock("../../../platform/bridge/use-bridge", async original => ({ ...await original<object>(), useBridge: () => null }));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), workspaceListSnapshot: async () => ({ workspaces: [], confirmedLocalWorkspaces: true, confirmedCloudWorkspaces: true }) }));
vi.mock("../../../shell/sidebar-workspace-menu", () => ({ SidebarWorkspaceMenu: (props: typeof io.menu) => { io.menu = props; return null; } }));

const { setInternalFeatureEnabled } = await import("../../settings/internal-features");
const { useWorkspaceStore } = await import("../../../state/store");
const initial = useWorkspaceStore.getState();
const { resetSectionLayoutForTests } = await import("../../../state/sidebar-section-layout");
const { AppSidebar } = await import("../../../shell/app-sidebar");
const { ShellSlotsProvider } = await import("../../../shell/shell-frame");
const { ShellTabStrip } = await import("../../../shell/shell-tab-strip");
const { useShellPage } = await import("../../../shell/use-shell-page");
const { TooltipProvider } = await import("../../../shared/ui/primitives");
const { AutomationSenderLine } = await import("../../agent/automation-sender-line");

const sender = { automationId: "au_1", runId: "ru_1", name: "Release notes", startedBy: "schedule" as const, at: "2026-12-30T16:20:00Z", late: false, event: null, asker: null };
function Window() {
  return createElement(TooltipProvider, null,
    createElement("output", { id: "page" }, useShellPage().activePage),
    createElement(ShellTabStrip),
    createElement(AutomationSenderLine, { sender }),
    createElement(ShellSlotsProvider, { value: { windowControls: null, rail: document.getElementById("rail"), sidebarAvailable: true } as never }, createElement(AppSidebar, { hidden: false })));
}
let root: Root;
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setTimeout(resolve, 0)); });
const show = async () => { await act(async () => { root.render(createElement(Window)); }); await settle(); };
const turn = (on: boolean) => act(async () => { setInternalFeatureEnabled("automations", on); });
const openPage = () => act(async () => { useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "automations" }); });
const rail = () => [...document.querySelectorAll("#rail button[aria-label]")].map(item => item.getAttribute("aria-label")!).filter(label => ["Workspaces", "Automations", "Search"].includes(label));
const page = () => document.getElementById("page")!.textContent;
const tabs = () => [...document.querySelectorAll("[data-shell-tab-id]")].map(tab => tab.textContent);
const sections = () => io.menu!.sections.items.map(item => item.label);

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.getAnimations ??= () => [];
  window.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
  io.asked.length = 0; io.staff = "developer";
  document.body.appendChild(document.createElement("div")).id = "rail";
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  act(() => root.unmount());
  setInternalFeatureEnabled("automations", false);
  document.body.innerHTML = ""; localStorage.clear(); resetSectionLayoutForTests(); useWorkspaceStore.setState(initial, true); vi.unstubAllGlobals();
});

it("shows nothing of Automations and asks nothing about them while the switch is off", async () => {
  await show();
  await openPage();
  await settle();
  expect(rail()).toEqual(["Workspaces", "Search"]);
  expect(page()).toBe("dashboard");
  expect(tabs()).not.toContain("Automations");
  expect(sections()).not.toContain("From automations");
  expect(document.querySelector("[data-automation-sender]")).toBeNull();
  expect(io.asked.filter(message => /automation/i.test(message))).toEqual([]);
});

it("needs a person of Zeros, whatever this window has stored", async () => {
  io.staff = null;
  await turn(true);
  await show();
  await openPage();
  expect(rail()).toEqual(["Workspaces", "Search"]);
  expect(page()).toBe("dashboard");
});

it("shows the rail item, the page with its tab, the section's row and the line in a chat once it is on, and takes them back", async () => {
  await show();
  await turn(true);
  expect(rail()).toEqual(["Workspaces", "Automations", "Search"]);
  await act(async () => { document.querySelector<HTMLElement>("[data-rail-automations]")!.click(); });
  await settle();
  expect(page()).toBe("automations");
  expect(tabs()).toContain("Automations");
  expect(document.querySelector("[data-rail-automations]")!.getAttribute("aria-current")).toBe("page");
  expect(document.querySelector("[data-automation-sender]")!.textContent).toBe("Sent byRelease notes");

  expect(sections().slice(-2)).toEqual(["My workspaces", "From automations"]);
  expect(io.menu!.sections.applied).toBe(false);
  await act(async () => { io.menu!.sections.onToggleHidden("automations", true); });
  expect(io.menu!.sections.applied).toBe(true);

  await turn(false);
  expect(rail()).toEqual(["Workspaces", "Search"]);
  expect(page()).toBe("dashboard");
  expect(io.menu!.sections.applied).toBe(false);
});
