// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotSummary } from "../../platform/cloud-bots";
import { TooltipProvider } from "../../shared/ui/primitives";
import { AVATAR_COLORS } from "../../features/bots/avatar";
import { clearBotsScope, scopeKey } from "../../features/bots/bots-data";
import { closeAllBots, forgetBotsScope, openAllBots, openBot } from "../../features/bots/bots-nav";
import type { ShellTab } from "../shell-tabs-model";
import { ShellTabStrip } from "../shell-tab-strip";

const scope = { userId: "user", organizationId: "33333333-3333-4333-8333-333333333333" };
const place = vi.hoisted(() => ({ scope: null as { userId: string; organizationId: string } | null, tabs: [] as unknown[], list: vi.fn() }));
vi.mock("../shell-tabs-store", async original => ({
  ...await original<typeof import("../shell-tabs-store")>(),
  useShellTabs: () => ({ tabs: place.tabs, activeId: "t1" }),
}));
vi.mock("../../features/bots/bots-data", async original => ({
  ...await original<typeof import("../../features/bots/bots-data")>(),
  useBotsScope: () => place.scope,
}));
vi.mock("../../platform/cloud-bots", async original => ({
  ...await original<typeof import("../../platform/cloud-bots")>(),
  listBots: place.list,
}));
vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const bot = (id: string, name: string): BotSummary => ({
  id, name, avatar: { version: 1, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" },
  revision: 1, updatedAt: "2026-12-18T10:00:00.000Z", lifecycle: "active", activity: "idle",
});
const key = scopeKey(scope);
const tab = (id: string) => document.querySelector(`[data-shell-tab-id='${id}']`)!;
const show = () => act(async () => root.render(createElement(TooltipProvider, { children: createElement(ShellTabStrip) })));

let root: Root;
beforeEach(() => {
  // jsdom has none.
  Element.prototype.getAnimations ??= () => [];
  window.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
  place.scope = scope;
  place.tabs = [{ id: "t1", destination: { kind: "bots" } }, { id: "t2", destination: { kind: "dashboard" } }] as ShellTab[];
  place.list.mockReset().mockResolvedValue([bot("a", "Scout"), bot("b", "Herald")]);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  clearBotsScope(scope);
  forgetBotsScope(key);
  document.body.innerHTML = "";
});

it("names the Bot that is open, with its face, and says Bots in All Bots", async () => {
  await show();
  expect(tab("t1").textContent).toBe("Scout");
  expect(tab("t1").getAttribute("title")).toBe("Scout");
  expect(tab("t1").querySelector(".lucide-bot")).toBeNull();
  expect(tab("t1").querySelector("[data-slot='bot-avatar']")).not.toBeNull();
  await act(async () => openBot(key, "b"));
  expect(tab("t1").textContent).toBe("Herald");
  await act(async () => openAllBots(key));
  expect(tab("t1").textContent).toBe("Bots");
  expect(tab("t1").querySelector(".lucide-bot")).not.toBeNull();
  await act(async () => closeAllBots(key, () => true));
  expect(tab("t1").textContent).toBe("Herald");
  // The other tabs are not Bots.
  expect(tab("t2").textContent).toBe("Home");
});

it("shows Home until the saved Bots tab is authorized and hides its contents on revocation", async () => {
  place.scope = null;
  await show();
  expect(tab("t1").textContent).toBe("Home");
  expect(place.list).not.toHaveBeenCalled();

  place.scope = scope;
  await show();
  await act(async () => openBot(key, "b"));
  expect(tab("t1").textContent).toBe("Herald");
  place.list.mockClear();
  place.scope = null;
  await show();
  expect(tab("t1").textContent).toBe("Home");
  expect(tab("t1").querySelector("[data-slot='bot-avatar']")).toBeNull();
  expect(place.list).not.toHaveBeenCalled();
  place.scope = scope;
  await show();
  expect(tab("t1").textContent).toBe("Herald");
});

it("reads nothing without a Bots tab", async () => {
  place.tabs = [{ id: "t2", destination: { kind: "dashboard" } }] as ShellTab[];
  await show();
  expect(tab("t2").textContent).toBe("Home");
  expect(place.list).not.toHaveBeenCalled();
});
