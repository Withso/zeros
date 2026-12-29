// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { BrowserSessionState } from "../../../features/browser/browser-session-activity-store";
import { ActivityScope } from "../../../shared/ui/loading/activity-scope";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { createBrowserTab } from "../tab-model";
import { WorkbenchTabStrip } from "../tab-strip";

const browser = vi.hoisted(() => ({ activity: null as unknown }));
vi.mock("../../../features/browser/browser-session-activity-store", async original => ({
  ...await original<typeof import("../../../features/browser/browser-session-activity-store")>(), useConversationBrowserActivity: () => browser.activity,
}));
vi.mock("../../../features/agent/sessions-hooks", async original => ({ ...await original<object>(), useAgentSessions: () => ({}) }));
vi.mock("../new-tab-menu", () => ({ WorkbenchNewTabMenu: () => null }));

it.each([["Local", "/repo/app"], ["Cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"]])(
  "rests a %s browser tab's name while Zeros isn't in front, and only while an agent works in it", async (_place, folder) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.getAnimations ??= () => [];
    let front = true;
    document.hasFocus = () => front;
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
    onTestFinished(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
    const tab = createBrowserTab({ url: "https://shop.example/", title: "Checkout" });
    const show = (status: BrowserSessionState["status"] | null) => {
      browser.activity = status && { status, actor: "agent", browserSessionId: "b1" };
      return act(async () => root.render(createElement(TooltipProvider, null, createElement(ActivityScope.Provider, { value: true },
        createElement(WorkbenchTabStrip, { tabs: [{ ...tab }], activeId: tab.id, folderKey: folder, workspaceId: null })))));
    };
    const come = (to: boolean) => act(async () => { front = to; window.dispatchEvent(new Event(to ? "focus" : "blur")); });
    const name = () => {
      const label = [...host.querySelectorAll("[data-workbench-tab] span")].find(span => span.classList.contains("truncate"))!;
      return [label.textContent, label.classList.contains("zeros-browser-tab-working"), label.hasAttribute("data-resting")];
    };
    await show("ready" as never);
    expect(name()).toEqual(["Checkout", true, false]);
    await come(false); expect(name()).toEqual(["Checkout", true, true]);
    await show("awaiting-confirmation"); expect(name()).toEqual(["Checkout", false, false]);
    await show("ready" as never); expect(name()).toEqual(["Checkout", true, true]);
    await come(true); expect(name()).toEqual(["Checkout", true, false]);
    await show(null); expect(name()).toEqual(["Checkout", false, false]);
  });
