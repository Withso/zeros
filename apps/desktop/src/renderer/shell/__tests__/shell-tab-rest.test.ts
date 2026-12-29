// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import { TooltipProvider } from "../../shared/ui/primitives";
import type { ShellTab } from "../shell-tabs-model";
import { ShellTabStrip } from "../shell-tab-strip";

const h = vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return { tabs: [] as unknown[], turn: null as "working" | null };
});
vi.mock("../shell-tabs-store", async original => ({ ...await original<object>(), useShellTabs: () => ({ tabs: h.tabs, activeId: "t1" }) }));
vi.mock("../sidebar-cloud-live", async original => ({ ...await original<object>(), useCloudLiveTurn: () => h.turn }));

const ids = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
it.each([
  ["a Local", "/repo/app"],
  ["a Cloud", cloudWorkspaceKey(ids)],
  ["another computer's", remoteWorkspaceRow({ hostId: ids.organizationId, workspaceId: ids.workspaceId }, { title: "there", branch: "" }).id],
])("rests the loader in %s window tab while Zeros isn't in front", async (_place, folder) => {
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
  h.tabs = [{ id: "t1", destination: { kind: "workspace", folder } } as ShellTab]; h.turn = "working";
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const show = () => act(async () => root.render(createElement(TooltipProvider, { children: createElement(ShellTabStrip) })));
  const come = (to: boolean) => act(async () => { front = to; window.dispatchEvent(new Event(to ? "focus" : "blur")); });
  const frames = vi.spyOn(window, "requestAnimationFrame");
  /** Whether anything still asks for frames, once what was running has had its turn. */
  const moves = async () => {
    await new Promise(done => { setTimeout(done, 40); });
    frames.mockClear();
    await new Promise(done => { setTimeout(done, 60); });
    return frames.mock.calls.length > 0;
  };
  await show();
  expect(host.querySelector("[data-shell-tab-id] [data-zeros-loader]")).not.toBeNull();
  expect(await moves()).toBe(true);
  await come(false);
  expect(await moves()).toBe(false);
  await come(true);
  expect(await moves()).toBe(true);
  h.tabs = []; await show();
  expect([watched.size, await moves()]).toEqual([0, false]);
});
