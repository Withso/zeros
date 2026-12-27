// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "33333333-3333-4333-8333-333333333333";
const SCOUT = "22222222-2222-4222-8222-222222222222";
const HERALD = "55555555-5555-4555-8555-555555555555";
const client = vi.hoisted(() => ({
  sendBotMessage: vi.fn(),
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
import { forgetPendingSends, pendingSend, sendToBot } from "../bot-send";
import { botKey, clearBotsScope, forgetBot, refreshBot, refreshBotsList, scopeKey } from "../bots-data";
import { forgetBotsScope, getBotsNav, openBot, setBotDraft } from "../bots-nav";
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
  const auth = { status: "authenticated", accounts: [], refreshAccounts: vi.fn(async () => {}) } as unknown as AuthContextValue;
  const page = createElement(BotsPageContent, { scope, organizationName: "Acme", active: true, sidebarSlot: slot, onReconnect: vi.fn() });
  act(() => root.render(createElement(AuthContext.Provider, { value: auth }, createElement(TooltipProvider, null, page))));
  await act(async () => { for (let turn = 0; turn < 10; turn++) await Promise.resolve(); });
};
const rows = () => [...slot.querySelectorAll("[data-sidebar-bot]")].map((row) => row.getAttribute("data-sidebar-bot"));

describe("a pending message while a Bot is missing", () => {
  const key = botKey(scope, HERALD);
  const bots = [bot(SCOUT, "Scout"), bot(HERALD, "Herald")];
  const missing = new ControlPlaneError(404, "not_found", "Not found");
  async function hold(uncertain = true) {
    client.sendBotMessage.mockRejectedValueOnce(uncertain ? new TypeError("offline")
      : new ControlPlaneError(409, "bot_delivery_unavailable", "Unavailable"));
    await sendToBot(ORG, HERALD, key, "Keep this request");
    return pendingSend(key)!;
  }
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
    client.getBot.mockReset();
    forgetPendingSends(scopeKey(scope).slice(0, -1));
  });

  for (const [read, method] of [["profile", client.getBot], ["history", client.getBotMessages]] as const) {
    it.each(["unconfirmed", "unavailable"])("keeps the %s message and draft through a " + read + " 404", async kind => {
      const held = await hold(kind === "unconfirmed");
      setBotDraft(key, "Next draft");
      await open(bots, HERALD);
      method.mockRejectedValueOnce(missing);
      await act(async () => refreshBot(scope, HERALD));
      expect(getBotsNav(scopeKey(scope)).selected).toBe(HERALD);
      expect(rows()).toContain(HERALD);
      expect(host.textContent).not.toContain(held.text);
      expect(host.textContent).not.toContain("On it.");
      expect(slot.textContent).not.toContain(session.title);
      expect(pendingSend(key)).toEqual(held);
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(host.querySelector("[data-bot-view]")?.getAttribute("data-bot-view")).toBe(HERALD);
      expect(host.textContent).toContain(held.text);
      expect(host.querySelector<HTMLTextAreaElement>("[data-bot-input]")?.value).toBe("Next draft");
      expect(client.sendBotMessage).toHaveBeenCalledTimes(1);
      if (kind === "unconfirmed") {
        client.sendBotMessage.mockResolvedValueOnce({ receipt: { id: "saved" } });
        await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Check again")!.click());
        expect(client.sendBotMessage.mock.calls[1]).toEqual(client.sendBotMessage.mock.calls[0]);
      }
    });
  }

  it("stops after one silent retry when the Bot is still listed", async () => {
    const held = await hold();
    await open(bots, HERALD);
    client.getBot.mockRejectedValueOnce(missing).mockRejectedValueOnce(missing).mockRejectedValueOnce(missing);
    await act(async () => refreshBot(scope, HERALD));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(client.getBot).toHaveBeenCalledTimes(3);
    expect(client.listBots.mock.calls.length).toBeLessThanOrEqual(3);
    expect(host.querySelector("[data-bot-retry]")).not.toBeNull();
    expect(host.textContent).not.toContain(held.text);
    expect(pendingSend(key)).toEqual(held);
    expect(client.sendBotMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps cached history hidden if the retry fails differently", async () => {
    const held = await hold();
    await open(bots, HERALD);
    client.getBotMessages.mockRejectedValueOnce(missing).mockRejectedValueOnce(new ControlPlaneError(503, "offline", "Offline"));
    await act(async () => refreshBot(scope, HERALD));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(host.textContent).not.toContain(held.text);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-bot-retry] button")!.click());
    expect(host.textContent).toContain(held.text);
    expect(client.sendBotMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps the pending message when a cold profile read is refused", async () => {
    const held = await hold();
    client.getBot.mockRejectedValueOnce(new ControlPlaneError(403, "github_cloud_access_denied", "No access"));
    await open(bots, HERALD);
    expect(pendingSend(key)).toEqual(held);
  });

  it("keeps the message on a 503 and clears it after deletion here", async () => {
    const held = await hold();
    await open(bots, HERALD);
    client.getBotMessages.mockRejectedValueOnce(new ControlPlaneError(503, "offline", "Offline"));
    await act(async () => refreshBot(scope, HERALD));
    expect(pendingSend(key)).toEqual(held);
    expect(host.textContent).toContain(held.text);
    client.listBots.mockResolvedValue([bots[0]]);
    await act(async () => forgetBot(scope, HERALD));
    expect(pendingSend(key)).toBeNull();
  });

  it("clears the message when a fresh list confirms deletion in another window", async () => {
    const held = await hold();
    const other = botKey({ ...scope, userId: "another" }, HERALD);
    client.sendBotMessage.mockRejectedValueOnce(new TypeError("offline"));
    await sendToBot(ORG, HERALD, other, "Other account");
    await open(bots, HERALD);
    client.listBots.mockRejectedValueOnce(new ControlPlaneError(503, "offline", "Offline"));
    await act(async () => refreshBotsList(scope));
    expect(pendingSend(key)).toEqual(held);
    client.listBots.mockResolvedValue([bots[0]]);
    await act(async () => refreshBotsList(scope));
    expect(pendingSend(key)).toBeNull();
    expect(pendingSend(other)?.text).toBe("Other account");
    expect(sessionStorage.getItem("zeros.bots.pending.v1")).not.toContain(held.key);
    forgetPendingSends(scopeKey({ ...scope, userId: "another" }).slice(0, -1));
    expect(getBotsNav(scopeKey(scope)).selected).toBe(SCOUT);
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

describe("All Bots", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const tile = (id: string) => host.querySelector(`[data-bot-tile="${id}"]`)?.textContent;

  it("shows the active Bots with nothing but the time", async () => {
    await open([
      bot(SCOUT, "Scout", { activity: "working", updatedAt: ago(3_600_000) }),
      bot(HERALD, "Herald", { hasRun: false, updatedAt: ago(1_000) }),
    ]);
    act(() => slot.querySelector<HTMLButtonElement>("[data-bots-all-toggle]")!.click());
    expect([...host.querySelectorAll("[role='tab']")].map((tab) => tab.textContent)).toEqual(["Active 2", "Archived 0"]);
    expect(host.querySelector("[role='tabpanel']")?.getAttribute("aria-label")).toBe("Active Bots");
    expect(tile(SCOUT)).toBe("Scout1h ago");
    expect(tile(HERALD)).toBe("HeraldJust now");
  });

  it("says only that no Bot is active when every Bot is archived", async () => {
    await open([bot(SCOUT, "Scout", { lifecycle: "archived" })]);
    expect([...host.querySelectorAll("[role='tab']")].map((tab) => tab.textContent)).toEqual(["Active 0", "Archived 1"]);
    expect(host.querySelector("[role='tabpanel']")?.textContent).toBe("No active Bots");
    expect(host.querySelector("[data-bots-empty]")).toBeNull();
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
