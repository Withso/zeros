// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "33333333-3333-4333-8333-333333333333";
const SCOUT = "22222222-2222-4222-8222-222222222222";
const HERALD = "55555555-5555-4555-8555-555555555555";
const client = vi.hoisted(() => ({
  listBots: vi.fn(),
  getBot: vi.fn(),
  getBotMessages: vi.fn(),
  getBotOptions: vi.fn(async () => ({ agents: [] })),
  watchBot: vi.fn(() => () => {}),
}));
vi.mock("../../../platform/cloud-bots", () => client);

import type { BotSummary } from "../../../platform/cloud-bots";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { AuthContext, type AuthContextValue } from "../../auth/auth-context";
import { ControlPlaneError } from "../../team/control-plane";
import { AVATAR_COLORS } from "../avatar";
import { clearBotsScope, scopeKey } from "../bots-data";
import { forgetBotsScope, openBot } from "../bots-nav";
import { BotsPageContent } from "../bots-page";

const scope = { userId: "user", organizationId: ORG };
const bot = (id: string, name: string, patch: Partial<BotSummary> = {}): BotSummary => ({
  id, name, avatar: { version: 1, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" },
  revision: 1, updatedAt: "2026-12-18T10:00:00.000Z", lifecycle: "active", activity: "idle", ...patch,
});
const session = { id: "44444444-4444-4444-8444-444444444444", kind: "session", title: "Trace the checkout timeout", repository: "acme/ledger" };

let host: HTMLDivElement;
let slot: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  clearBotsScope(scope);
  forgetBotsScope(scopeKey(scope));
  client.getBot.mockImplementation(async (_org: string, id: string) => ({
    ...bot(id, id === SCOUT ? "Scout" : "Herald"), organizationId: ORG, ownerUserId: "user", projectId: null, instructions: null,
    agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false, createdAt: "2026-12-18T10:00:00.000Z",
  }));
  host = document.createElement("div");
  slot = document.createElement("div");
  document.body.append(host, slot);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  slot.remove();
  vi.unstubAllGlobals();
});

const open = async (bots: BotSummary[], selected?: string) => {
  client.listBots.mockResolvedValue(bots);
  client.getBotMessages.mockImplementation(async (_org: string, id: string) => ({
    messages: [{ id: "t1:reply", role: "bot", text: "On it.", createdAt: "2026-12-18T10:00:00.000Z", results: [session] }],
    nextAfter: null, queue: [], lifecycle: bots.find((entry) => entry.id === id)?.lifecycle ?? "active", activity: "idle", recovery: null,
  }));
  if (selected) openBot(scopeKey(scope), selected);
  act(() => root.render(createElement(TooltipProvider, null, createElement(BotsPageContent, {
    scope, organizationName: "Acme", active: true, sidebarSlot: slot, onReconnect: vi.fn(),
  }))));
  await act(async () => { for (let turn = 0; turn < 10; turn++) await Promise.resolve(); });
};
const rows = () => [...slot.querySelectorAll("[data-sidebar-bot]")].map((row) => row.getAttribute("data-sidebar-bot"));

describe("a membership that ended", () => {
  it("hides the Bots at once and offers another organization", async () => {
    client.listBots.mockRejectedValue(new ControlPlaneError(403, "forbidden", "No access"));
    const auth = { status: "authenticated", accounts: [], refreshAccounts: vi.fn(async () => {}) } as unknown as AuthContextValue;
    const page = createElement(BotsPageContent, { scope, organizationName: "Acme", active: true, sidebarSlot: slot, onReconnect: vi.fn() });
    act(() => root.render(createElement(AuthContext.Provider, { value: auth }, createElement(TooltipProvider, null, page))));
    await act(async () => { for (let turn = 0; turn < 10; turn++) await Promise.resolve(); });
    const message = host.querySelector("[data-bots-message]")!;
    expect(message.textContent).toContain("You’re no longer in Acme");
    const button = [...message.querySelectorAll("button")].find((entry) => entry.textContent === "Switch organization")!;
    expect(button).toBeDefined();
    await act(async () => { button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(document.querySelector("[data-organization-rows] [role='menuitem']")).not.toBeNull();
  });
});

describe("the sidebar beside an archived Bot", () => {
  it("keeps the open archived Bot's Sessions, and its row out of the list", async () => {
    await open([bot(SCOUT, "Scout"), bot(HERALD, "Herald", { lifecycle: "archived" })], HERALD);
    expect(host.querySelector("[data-bot-view]")?.getAttribute("data-bot-view")).toBe(HERALD);
    expect(rows()).toEqual([SCOUT]);
    expect(slot.querySelector("[aria-current='page']")).toBeNull();
    expect(slot.querySelector("[data-bot-sessions]")?.textContent).toContain("Trace the checkout timeout");
  });

  it("says that no Bot is active when every Bot is archived", async () => {
    await open([bot(SCOUT, "Scout", { lifecycle: "archived" })]);
    expect(rows()).toEqual([]);
    expect(slot.textContent).toContain("No active Bots");
    // All Bots is open: no Bot is selected, so no Sessions either.
    expect(slot.querySelector("[data-bot-sessions]")).toBeNull();
  });

  it("never says so to an owner who has no Bot at all", async () => {
    await open([]);
    expect(slot.textContent).not.toContain("No active Bots");
  });
});

describe("the top of the page", () => {
  it("leaves no empty strip above the Bot, and frames its settings button", async () => {
    await open([bot(SCOUT, "Scout")]);
    const page = host.querySelector("[data-bots-page]")!;
    expect(page.firstElementChild?.contains(page.querySelector("[data-bot-view]"))).toBe(true);
    expect(page.querySelector("[data-bot-gear]")?.classList.contains("border-transparent")).toBe(false);
  });
});
