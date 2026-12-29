// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { ConversationSummaryIsland, ConversationSummaryProvider, ConversationSummaryTrigger } from "../conversation-summary";

const h = vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return { folder: "", action: { id: "dev", name: "Dev server", icon: "play" } };
});
vi.mock("../../../state/use-active-workspace", () => ({
  useActiveWorkspace: () => ({ workspace: { id: "w", path: h.folder, branch: "main" }, folder: h.folder, project: { isGitRepository: false }, repositoryWorkspace: null }),
}));
vi.mock("../../terminal/use-run-control", () => ({
  useRunControl: () => ({ actions: [h.action], actionsReady: true, actionsError: null, startRun: vi.fn(), stopRun: vi.fn(), runIdFor: (id: string) => id }),
}));
vi.mock("../../terminal/last-run-action", () => ({ useRunMenuActions: () => [h.action] }));
vi.mock("../../terminal/use-run-status", () => ({ useRunStatuses: () => ({ statuses: { dev: { state: "running" } }, ready: true, failed: false }) }));
vi.mock("../../terminal/use-run-preview-urls", () => ({ useRunPreviewUrls: () => ({}) }));
vi.mock("../../use-workspace-change-lines", () => ({ useWorkspaceChangeLines: () => ({ additions: 0, deletions: 0 }) }));
vi.mock("../../../features/repositories/use-repository-remote", () => ({ useRepositoryRemote: () => ({ remoteUrl: null }) }));

const cloud = cloudWorkspaceKey({ organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" });
// The Summary lies beside the chat, or opens from the header while the workbench is open.
it.each([
  ["a Local", "beside the chat", "/repo/app", true],
  ["a Cloud", "beside the chat", cloud, true],
  ["a Local", "opened from the header", "/repo/app", false],
  ["a Cloud", "opened from the header", cloud, false],
])("rests a running script's loader in %s Summary %s while Zeros isn't in front", async (_place, _where, folder, docked) => {
  let front = true;
  document.hasFocus = () => front;
  Element.prototype.getAnimations ??= () => [];
  Element.prototype.checkVisibility ??= () => true;
  window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  const watched = new Set<Element>();
  vi.stubGlobal("IntersectionObserver", class {
    observe(element: Element) { watched.add(element); }
    unobserve(element: Element) { watched.delete(element); }
    disconnect() { watched.clear(); }
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 700));
  h.folder = folder;
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const come = (to: boolean) => act(async () => { front = to; window.dispatchEvent(new Event(to ? "focus" : "blur")); });
  const toggle = () => act(async () => { host.querySelector<HTMLElement>('[aria-label="Summary"]')!.click(); });
  /** How each bar of the run's loader stands: its animation, and whether it is paused. */
  const bars = () => [...document.querySelectorAll<SVGElement>("[data-summary-run-action] [data-run-stream] svg > *")]
    .map(bar => bar.style.animationPlayState || "running");
  await act(async () => root.render(createElement(TooltipProvider, { children: createElement(ConversationSummaryProvider, {
    workbenchCollapsed: docked, onRevealWorkbench: () => {},
    children: createElement("div", { "data-pane-root": "" }, createElement(ConversationSummaryTrigger), createElement(ConversationSummaryIsland)),
  }) })));
  if (!docked) await toggle();
  const count = bars().length;
  expect([count > 0, new Set(bars())]).toEqual([true, new Set(["running"])]);
  await come(false);
  expect([bars().length, new Set(bars())]).toEqual([count, new Set(["paused"])]);
  await come(true);
  expect(new Set(bars())).toEqual(new Set(["running"]));
  await toggle();
  expect([bars(), watched.size]).toEqual([[], 0]);
});
