// @vitest-environment jsdom
import { act, createElement as h, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectWorkbench, useWorkspaceStore } from "../../../state/workspace-store";
import { ActionsCtx } from "../../../features/agent/sessions-context";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { peekFirstWorkbenchPanel, resetFirstPanelForTests } from "../first-panel";
import { createBrowserTab, createFilesTab, defaultTabs } from "../tab-model";
import { WorkbenchPane } from "../workbench-pane";

let workspace: { id: string; path: string; placement: string; organizationId: string | null };
vi.mock("../../../state/use-active-workspace", () => ({
  useActiveWorkspace: () => ({ workspace, project: null, repositoryWorkspace: workspace }),
}));
vi.mock("../diff-worker-pool", () => ({ DiffWorkerPoolProvider: Fragment }));
vi.mock("../design-deck", () => ({ RetainedDesignDeck: () => null }));
vi.mock("../tab-content", () => ({ WorkbenchTabContent: () => null }));
vi.mock("../tabs/terminal-tab", () => ({ TerminalPanel: () => null }));
vi.mock("../tabs/changes-tab", () => ({ useWorkspaceChangeCount: () => 0 }));

let root: Root;
const current = () => selectWorkbench(useWorkspaceStore.getState());
const click = (label: string) => act(() => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  resetFirstPanelForTests();
  vi.unstubAllGlobals();
});

const org = "11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";
describe.each([
  ["local", "/personal/project", null],
  ["local", "/organization/project", org],
  ["cloud", `cloud://${org}/${id}`, org],
  ["remote", `remote://${org}/${id}`, null],
] as const)("first panel in %s %s", (placement, path, organizationId) => {
  it("ignores the neighbour on close and remembers an explicit selection", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    workspace = { id: path, path, placement, organizationId };
    useWorkspaceStore.setState({ activePage: "workspace", activeChatId: null, newAgentFolder: path, workbenchByScope: { [path]: defaultTabs() } });
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => root.render(h(TooltipProvider, null, h(ActionsCtx.Provider, { value: {} as never },
      h(WorkbenchPane, { onToggleWorkbench: () => {} })))));
    const { dispatch } = useWorkspaceStore.getState();
    const choice = () => peekFirstWorkbenchPanel(organizationId ?? "local");
    click("Setup");
    expect(choice()).toBe("terminal");
    click("Files");
    expect(choice()).toBe("files");
    act(() => dispatch({ type: "ADD_WORKBENCH_TAB", tab: createBrowserTab() }));
    click("Close Browser");
    expect(current().activeId).toBe(current().tabs.find(tab => tab.terminalId === "setup")?.id);
    expect(choice()).toBe("files");
    click("Setup");
    expect(choice()).toBe("terminal");
    act(() => dispatch({ type: "ADD_WORKBENCH_TAB", tab: createFilesTab("hello.ts") }));
    expect(choice()).toBe("files");
    act(() => dispatch({ type: "OPEN_WORKBENCH_TERMINAL", scope: path, terminalId: "shell", title: "Terminal" }));
    expect(choice()).toBe("terminal");
    act(() => dispatch({
      type: "RECONCILE_WORKBENCH_TERMINALS", scope: path, titles: [["setup", "Setup"]],
      sessionsReady: true, actionsReady: true,
    }));
    expect(current().activeId).toBe(current().tabs.find(tab => tab.filePath === "hello.ts")?.id);
    expect(choice()).toBe("terminal");
    click("hello.ts");
    expect(choice()).toBe("files");
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", metaKey: true, altKey: true })); });
    expect(choice()).toBe("terminal");
  });
});
