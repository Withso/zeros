// @vitest-environment jsdom
// Two Bots of one owner. Their machines go to sleep by themselves, and the
// window hears it only about the Bot on screen. The stand-in answers the list,
// the profile and the conversation from the same machine, as the service does.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "33333333-3333-4333-8333-333333333333";
const PEBBLE = "22222222-2222-4222-8222-222222222222";
const SPROUT = "55555555-5555-4555-8555-555555555555";
const client = vi.hoisted(() => ({
  listBots: vi.fn(), getBot: vi.fn(), getBotMessages: vi.fn(),
  getBotOptions: vi.fn(async () => ({ agents: [] })), watchBot: vi.fn(),
}));
vi.mock("../../../platform/cloud-bots", () => client);

import type { BotActivity, BotSummary } from "../../../platform/cloud-bots";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { AuthContext, type AuthContextValue } from "../../auth/auth-context";
import { ControlPlaneError } from "../../team/control-plane";
import { AVATAR_COLORS } from "../avatar";
import { clearBotsScope, scopeKey } from "../bots-data";
import { forgetBotsScope, openBot } from "../bots-nav";
import { BotsPageContent } from "../bots-page";

const scope = { userId: "user", organizationId: ORG };
const time = "2026-12-26T21:32:00.000Z";
/** What each machine does now. */
const machines: Record<string, BotActivity> = {};
const summary = (id: string): BotSummary => ({
  id, name: id === PEBBLE ? "Pebble" : "Sprout", avatar: { version: 1, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" },
  revision: 1, updatedAt: time, lifecycle: "active", activity: machines[id]!,
});
const conversation = (id: string) => ({
  messages: [{ id: `${id}:reply`, role: "bot", text: `${summary(id).name} is ready.`, createdAt: time }],
  nextAfter: null, queue: [], lifecycle: "active", activity: machines[id]!, recovery: null,
});
/** The window follows this Bot, and hears from the service that something changed. */
let followed: { id: string; changed: () => void } | null = null;

let host: HTMLDivElement;
let slot: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); });

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date("2026-12-26T21:40:00.000Z") });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  clearBotsScope(scope);
  forgetBotsScope(scopeKey(scope));
  Object.assign(machines, { [PEBBLE]: "idle", [SPROUT]: "idle" });
  client.listBots.mockReset().mockImplementation(async () => [summary(PEBBLE), summary(SPROUT)]);
  client.getBot.mockReset().mockImplementation(async (_org: string, id: string) => ({
    ...summary(id), organizationId: ORG, ownerUserId: "user", projectId: null, instructions: null,
    agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false, createdAt: time,
  }));
  client.getBotMessages.mockReset().mockImplementation(async (_org: string, id: string) => conversation(id));
  client.watchBot.mockReset().mockImplementation((_org: string, id: string, changed: () => void) => {
    const own = { id, changed };
    followed = own;
    return () => { if (followed === own) followed = null; };
  });
  host = document.createElement("div");
  slot = document.createElement("div");
  document.body.append(host, slot);
  root = createRoot(host);
  const auth = { status: "authenticated", accounts: [], refreshAccounts: vi.fn(async () => {}) } as unknown as AuthContextValue;
  const page = createElement(BotsPageContent, { scope, organizationName: "Acme", active: true, sidebarSlot: slot, onReconnect: vi.fn() });
  openBot(scopeKey(scope), SPROUT);
  act(() => root.render(createElement(AuthContext.Provider, { value: auth }, createElement(TooltipProvider, null, page))));
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  slot.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** The service tells the window about the Bot on screen; the answer comes at once. */
const tell = async () => { act(() => followed!.changed()); await pass(1); };
const select = (id: string) => act(() => { slot.querySelector<HTMLElement>(`[data-sidebar-bot="${id}"] button`)!.click(); });
const machine = () => {
  const pill = host.querySelector<HTMLButtonElement>("[data-bot-name-pill]")!;
  if (!document.querySelector("[data-bot-details]")) act(() => pill.click());
  const rows = [...document.querySelectorAll("[data-bot-details] dt")];
  return rows.find((row) => row.textContent === "Machine")!.nextElementSibling!.textContent;
};
/** Both slept while Pebble was on screen; the window read the list again for Pebble. */
const bothFallAsleep = async () => {
  await pass(1_000);
  select(PEBBLE);
  await tell();
  await pass(15 * 60_000);
  Object.assign(machines, { [PEBBLE]: "sleeping", [SPROUT]: "sleeping" });
  await tell();
  expect(machine()).toBe("Cloud · Asleep");
};

describe("a machine that went to sleep while another Bot was on screen", () => {
  it("is asleep at once on return: the list already said so", async () => {
    expect(machine()).toBe("Cloud · Awake");
    await bothFallAsleep();
    // The conversation is still being read.
    client.getBotMessages.mockImplementation(() => new Promise(() => {}));
    select(SPROUT);
    expect(host.querySelector("[data-bot-view]")!.getAttribute("data-bot-view")).toBe(SPROUT);
    expect(machine()).toBe("Cloud · Asleep");
    expect(host.textContent).toContain("Sprout is ready.");
  });

  it("stays asleep when the conversation can't be read again", async () => {
    await bothFallAsleep();
    client.getBotMessages.mockRejectedValue(new ControlPlaneError(502, "bad_gateway", "Bad gateway"));
    select(SPROUT);
    await tell();
    await pass(60_000);
    expect(machine()).toBe("Cloud · Asleep");
  });

  it("keeps the last word until a newer one is there, and asks for nothing more than before", async () => {
    await pass(1_000);
    select(PEBBLE);
    await tell();
    await pass(15 * 60_000);
    // Nobody told the window yet.
    machines[SPROUT] = "sleeping";
    for (const read of [client.listBots, client.getBot, client.getBotMessages]) read.mockClear();
    let answer!: () => void;
    client.getBotMessages.mockImplementation((_org: string, id: string) => new Promise((resolve) => { answer = () => resolve(conversation(id)); }));
    select(SPROUT);
    expect(machine()).toBe("Cloud · Awake");
    expect(document.querySelector("[data-bot-details] [aria-busy]")).toBeNull();
    // Opening a Bot reads its row, its profile and its conversation; the row is there first.
    await tell();
    expect(machine()).toBe("Cloud · Asleep");
    await act(async () => answer());
    await settle();
    await act(async () => answer());
    await settle();
    expect(machine()).toBe("Cloud · Asleep");
    expect(client.listBots).toHaveBeenCalledTimes(1);
    const before = client.getBotMessages.mock.calls.length;
    await pass(10 * 60_000);
    expect(client.listBots).toHaveBeenCalledTimes(1);
    expect(client.getBotMessages).toHaveBeenCalledTimes(before);
  });

  it("never lets an older list speak against a newer conversation", async () => {
    await bothFallAsleep();
    client.listBots.mockRejectedValue(new ControlPlaneError(502, "bad_gateway", "Bad gateway"));
    machines[SPROUT] = "working";
    await pass(1_000);
    select(SPROUT);
    await tell();
    expect(machine()).toBe("Cloud · Awake");
    machines[SPROUT] = "sleeping";
    await tell();
    await pass(60_000);
    expect(machine()).toBe("Cloud · Asleep");
  });

  it("isn't mixed into an older conversation, which would offer to send a waiting message that is already gone", async () => {
    machines[SPROUT] = "working";
    client.getBotMessages.mockImplementation(async (_org: string, id: string) => ({
      ...conversation(id), queue: id === SPROUT && machines[id] === "working" ? [{ id: `${id}:next`, text: "Then check payouts", revision: 1, editing: false }] : [],
    }));
    await tell();
    expect(host.querySelector("[data-bot-pending]")!.textContent).toContain("Then check payouts");
    await bothFallAsleep();
    client.getBotMessages.mockImplementation(() => new Promise(() => {}));
    select(SPROUT);
    expect(machine()).toBe("Cloud · Asleep");
    expect(host.querySelector("[data-bot-pending]")!.textContent).toContain("Then check payouts");
    expect(host.querySelector("[data-bot-pending-action]")).toBeNull();
  });
});
