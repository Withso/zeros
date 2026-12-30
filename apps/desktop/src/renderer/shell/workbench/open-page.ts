import { useWorkspaceStore, workbenchScopeForFolder, type Action } from "../../state/workspace-store";
import { pagesOfAnotherComputer, workspacePreviewAvailable } from "../../platform/cloud-workspace-access";
import { browserFrameName } from "../../features/browser/browser-frame-name";
import { askRemotePage } from "../../features/browser/use-remote-page";
import { canonicalBrowsableHttpUrl, createBrowserTab, defaultScopeFor, type BrowserPreviewSource, type WorkbenchTab } from "./tab-model";

export interface BrowserOpenOptions {
  url?: string;
  title?: string;
  previewSource?: BrowserPreviewSource;
}

/** Resolve a browser-open intent without I/O. Exact URLs reuse their mounted
 * page; a shortcut with no URL reveals the active or most-recent Browser,
 * allocating a blank tab only when the workspace has none. A cloud workspace
 * `scope` has no Browser: nothing opens or comes forward there. */
export function planBrowserOpen(
  tabs: WorkbenchTab[],
  activeId: string | null,
  options?: BrowserOpenOptions,
  scope?: string,
): Extract<Action, { type: "ADD_WORKBENCH_TAB" | "ACTIVATE_WORKBENCH_TAB" }> | null {
  if (scope !== undefined && !workspacePreviewAvailable(scope)) return null;
  if (options?.url !== undefined) {
    const url = canonicalBrowsableHttpUrl(options.url);
    if (!url) return null;
    const existing = tabs.find(
      (tab) => tab.type === "browser" && tab.url === url && JSON.stringify(tab.previewSource) === JSON.stringify(options.previewSource),
    );
    if (existing) {
      return { type: "ACTIVATE_WORKBENCH_TAB", id: existing.id };
    }
    return {
      type: "ADD_WORKBENCH_TAB",
      tab: createBrowserTab({ url, title: options.title, previewSource: options.previewSource }),
    };
  }

  const active = tabs.find(
    (tab) => tab.id === activeId && tab.type === "browser",
  );
  const recent = [...tabs].reverse().find((tab) => tab.type === "browser");
  const target = active ?? recent;
  if (target) return { type: "ACTIVATE_WORKBENCH_TAB", id: target.id };
  return { type: "ADD_WORKBENCH_TAB", tab: createBrowserTab() };
}

/** Opens or shows a page in the Browser of that workspace, whichever one is in front. False: it is no page. */
export function openPage(folder: string, options: BrowserOpenOptions): boolean {
  const scope = workbenchScopeForFolder(folder), { workbenchByScope, dispatch } = useWorkspaceStore.getState();
  const { tabs, activeId } = workbenchByScope[scope] ?? defaultScopeFor(scope), action = planBrowserOpen(tabs, activeId, options);
  if (action) dispatch({ ...action, scope });
  // Its tab is there. If the person stopped its page, this asks for it.
  if (action?.type === "ACTIVATE_WORKBENCH_TAB" && options.url && pagesOfAnotherComputer(folder)) void askRemotePage({ do: "visit", tab: browserFrameName(action.id, scope) });
  return !!action;
}
