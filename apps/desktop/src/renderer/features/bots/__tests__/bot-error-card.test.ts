// @vitest-environment jsdom
// An error after a message to a Bot, as a session shows its own: a card with
// what to do about it, on the side of the answers.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BOT = "22222222-2222-4222-8222-222222222222";
const ORG = "33333333-3333-4333-8333-333333333333";
const client = vi.hoisted(() => ({
  getBot: vi.fn(), getBotMessages: vi.fn(), getBotOptions: vi.fn(), getBotFile: vi.fn(), getBotResult: vi.fn(), listBots: vi.fn(),
  watchBot: vi.fn(() => () => {}), updateBot: vi.fn(), updateBotQueue: vi.fn(), removeBotQueueItem: vi.fn(), sendBotQueueItem: vi.fn(),
  performBotAction: vi.fn(), retryBotWake: vi.fn(), retryBotMessage: vi.fn(), sendBotMessage: vi.fn(),
}));
vi.mock("../../../platform/cloud-bots", () => client);
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...await original<typeof import("../../../shared/ui/primitives/elements")>(), toast,
}));
vi.mock("../../../platform/cloud-github-levels", () => ({ getCloudProjects: vi.fn(async () => ({ projects: [] })) }));
vi.mock("../../settings/cloud-provider-connection", async (original) => ({
  ...await original<typeof import("../../settings/cloud-provider-connection")>(),
  readCloudOrganizationConnections: vi.fn(async () => ({ credentials: [], connections: [{ provider: "claude", connected: true }] })),
}));

import type { BotMessage, BotQueueItem, BotSummary } from "../../../platform/cloud-bots";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import * as settingsNavigation from "../../settings/settings-navigation";
import { ControlPlaneError } from "../../team/control-plane";
import { AVATAR_COLORS } from "../avatar";
import { discardPendingSend } from "../bot-send";
import { BotView } from "../bot-view";
import { botHistoryCache, botKey, clearBotsScope } from "../bots-data";
import { setBotDraft } from "../bots-nav";

const scope = { userId: "user", organizationId: ORG };
const key = botKey(scope, BOT);
const at = "2026-12-29T10:02:00.000Z";
const summary: BotSummary = {
  id: BOT, name: "Scout", avatar: { version: 1, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" },
  revision: 4, updatedAt: at, lifecycle: "active", activity: "failed",
};
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const OPUS = { agent: "claude" as const, model: "claude-opus-5-5", effort: "high", fast: false };
const asked = (n: number, patch: Partial<BotMessage> = {}): BotMessage =>
  ({ id: uid(n), role: "user", text: "Why is the test check on main red?", createdAt: at, status: "failed", choice: OPUS, ...patch });
const waiting: BotQueueItem = { id: uid(90), text: "How would you repair it?", revision: 1, editing: false };

const REFUSED = "The provider rejected its credentials. Reconnect the provider account, then try again.";
const UNKNOWN = "The agent could not complete this request.";
const RESTARTED = "The worker restarted before this turn finished.";

let page: Record<string, unknown>;
let host: HTMLDivElement;
let root: Root;
const reconnect = vi.fn();

/** What the service says. Without `retryMessageId` it is one from before the named Retry. */
const says = (messages: BotMessage[], patch: Record<string, unknown> = {}) => {
  page = { messages, nextAfter: null, queue: [], lifecycle: "active", activity: "failed", recovery: null, ...patch };
};
/** Takes the named request as a new try, and gives the same receipt for the same one. */
const takesRetry = () => client.retryBotMessage.mockImplementation(async (_org: string, _bot: string, id: string) => {
  const messages = page.messages as BotMessage[];
  const old = messages.find((message) => message.id === id)!;
  if (messages.at(-1) === old) page = { ...page, messages: [...messages, asked(50, { text: old.text, status: "working" })], activity: "working", retryMessageId: null };
  return { id: uid(50), ordinal: 2, sentAt: at };
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const mock of [...Object.values(client), toast, toast.error, reconnect]) mock.mockReset();
  client.watchBot.mockImplementation(() => () => {});
  client.getBot.mockImplementation(async () => ({ ...summary, organizationId: ORG, ownerUserId: "user", projectId: null, instructions: null, ...OPUS, createdAt: at }));
  client.getBotMessages.mockImplementation(async () => page);
  client.getBotOptions.mockResolvedValue({ agents: [{ id: "claude", defaultModel: OPUS.model, models: [{ id: OPUS.model, label: "Claude Opus 5.5", effortLevels: ["high"], defaultEffort: "high", supportsFast: false }] }] });
  clearBotsScope(scope);
  discardPendingSend(key);
  setBotDraft(key, "");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const show = async () => {
  act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
    scope, summary, active: true, onOpenGeneral: vi.fn(), onReconnect: reconnect,
  }))));
  await settle();
};
const again = async () => { await act(async () => { botHistoryCache.invalidate(key); }); await settle(); };
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-bot-turn-failure]")];
const buttons = (row: Element | undefined) => [...row?.querySelectorAll("button") ?? []];
const labels = (row: Element | undefined) => buttons(row).map((button) => button.textContent!.trim());
const sentence = (row: Element | undefined) => row?.querySelector("[data-agent-notice] > div")?.textContent;
const pressRetry = () => act(async () => { buttons(rows()[0]).find((button) => /Retry/.test(button.textContent!))!.click(); });
const input = () => host.querySelector<HTMLTextAreaElement>("[data-bot-input]")!;

describe("an error after a message to a Bot", () => {
  it.each([
    ["a refused login", { failureReason: "auth-required" }, REFUSED, ["Sign in", "Retry"]],
    ["no answer", {}, UNKNOWN, ["Retry"]],
    ["a reason this version doesn't know", { failureReason: "newer-reason" }, UNKNOWN, ["Retry"]],
    ["an interruption", { status: "interrupted" as const }, RESTARTED, ["Retry"]],
  ])("is the session's card after %s", async (_name, patch, words, offered) => {
    says([asked(1, { status: "answered" }), { id: uid(1) + ":reply", role: "bot", text: "One of them is red.", createdAt: at }, asked(2, patch)], { retryMessageId: uid(2) });
    await show();
    const [card, ...more] = rows();
    expect(more).toEqual([]);
    expect(sentence(card)).toBe(words);
    expect(labels(card)).toEqual(offered);
    expect(host.querySelector("[data-bot-turn-outcome]")).toBeNull();
    // After the message, where the answers start, without a face or a name.
    const bubble = host.querySelectorAll("[data-bot-user-message]")[1]!;
    expect(bubble.nextElementSibling).toBe(card);
    expect(bubble.contains(card!)).toBe(false);
    expect(card!.className).toContain("pl-8");
    expect(card!.textContent).not.toContain("Scout");
    expect(card!.querySelector("[data-slot='bot-avatar'], canvas")).toBeNull();
    // The thin border of the Bot's file card, never wider than an answer.
    const surface = card!.querySelector("[data-agent-notice]")!.className.split(" ");
    expect(surface).toEqual(expect.arrayContaining(["border", "border-border1", "bg-bg1-raised", "w-fit", "max-w-7/8"]));
  });

  it("stays a small line when the person stopped it", async () => {
    says([asked(1, { status: "cancelled" })], { activity: "idle", retryMessageId: null });
    await show();
    expect(rows()).toEqual([]);
    expect(host.querySelector("[data-bot-turn-outcome]")!.textContent).toBe("Stopped");
  });

  it("keeps the words of a machine that didn't start, where no card at the bottom says it", async () => {
    says([asked(1, { failureReason: "wake_failed" })], { lifecycle: "archived", retryMessageId: null });
    await show();
    expect(rows()).toEqual([]);
    expect(host.querySelector("[data-bot-turn-outcome]")!.textContent).toBe("No answer");
  });

  it("opens Settings at the agent that was refused, sends nothing and keeps the draft", async () => {
    const order: string[] = [];
    vi.spyOn(settingsNavigation, "requestProviderSettings").mockImplementation((agent) => { order.push(agent); });
    reconnect.mockImplementation(() => { order.push("page"); });
    says([asked(1, { failureReason: "auth-required", choice: { agent: "cursor", model: "default", effort: null, fast: false } })], { retryMessageId: uid(1) });
    setBotDraft(key, "Then look at the other checks.");
    await show();
    await act(async () => { buttons(rows()[0])[0]!.click(); });
    expect(order).toEqual(["cursor", "page"]);
    act(() => root.render(createElement("div")));
    await show();
    expect(input().value).toBe("Then look at the other checks.");
    expect(labels(rows()[0])).toEqual(["Sign in", "Retry"]);
    expect(client.retryBotMessage).not.toHaveBeenCalled();
    expect(client.sendBotMessage).not.toHaveBeenCalled();

    // A message that names no agent went to the Bot's own.
    order.length = 0;
    says([asked(1, { failureReason: "auth-required", choice: undefined })], { retryMessageId: uid(1) });
    await again();
    await act(async () => { buttons(rows()[0])[0]!.click(); });
    expect(order).toEqual(["claude", "page"]);
  });
});

describe("Retry where the service names the message", () => {
  it("asks for that message once, is busy meanwhile, and leaves the old card without buttons above the new try", async () => {
    says([asked(1, { failureReason: "auth-required" })], { retryMessageId: uid(1) });
    setBotDraft(key, "Then look at the other checks.");
    await show();
    let answer!: () => void;
    takesRetry();
    const take = client.retryBotMessage.getMockImplementation()!;
    client.retryBotMessage.mockImplementation(async (...args: unknown[]) => { await new Promise<void>((resolve) => { answer = resolve; }); return take(...args); });
    const retry = buttons(rows()[0])[1]!;
    act(() => { retry.click(); retry.click(); });
    act(() => { retry.click(); });
    expect(buttons(rows()[0]).map((button) => button.disabled)).toEqual([true, true]);
    await act(async () => { answer(); });
    await settle();
    expect(client.retryBotMessage.mock.calls).toEqual([[ORG, BOT, uid(1)]]);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(host.querySelectorAll("[data-bot-user-message]")).toHaveLength(2);
    expect(rows()).toHaveLength(1);
    expect(sentence(rows()[0])).toBe(REFUSED);
    expect(labels(rows()[0])).toEqual([]);
    expect(rows()[0]!.nextElementSibling).toBe(host.querySelectorAll("[data-bot-user-message]")[1]);
    expect(input().value).toBe("Then look at the other checks.");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("also while a second message waits, which stays where it is", async () => {
    says([asked(1)], { retryMessageId: uid(1), queue: [waiting] });
    await show();
    expect(labels(rows()[0])).toEqual(["Retry"]);
    takesRetry();
    await pressRetry();
    await settle();
    expect(client.retryBotMessage).toHaveBeenCalledTimes(1);
    expect(client.sendBotQueueItem).not.toHaveBeenCalled();
    expect(host.querySelectorAll("[data-bot-user-message]")).toHaveLength(2);
    expect(rows().map(labels)).toEqual([[]]);
    expect(host.querySelector("[data-bot-queue-row]")!.textContent).toContain(waiting.text);
  });

  it("stands with the last message and asks for the try that is named, also when that has another ID", async () => {
    // One message may stand for several tries: it keeps the first one's ID, and the latest is named.
    says([asked(1), asked(2, { failureReason: "auth-required" })], { retryMessageId: uid(7) });
    await show();
    expect(rows().map(labels)).toEqual([[], ["Sign in", "Retry"]]);
    client.retryBotMessage.mockImplementation(async () => {
      client.getBotMessages.mockRejectedValue(new Error("Failed to fetch"));
      return { id: uid(8), ordinal: 3, sentAt: at };
    });
    await act(async () => { buttons(rows()[1])[1]!.click(); });
    await settle();
    expect(client.retryBotMessage.mock.calls).toEqual([[ORG, BOT, uid(7)]]);
    expect(rows().map(labels)).toEqual([[], []]);
    // The next try failed as well, under the same message.
    page = { ...page, retryMessageId: uid(8) };
    client.getBotMessages.mockImplementation(async () => page);
    await again();
    expect(rows().map(labels)).toEqual([[], ["Sign in", "Retry"]]);
  });

  it("isn't there when no message is named, but Sign in is", async () => {
    says([asked(1), asked(2, { failureReason: "auth-required" })], { retryMessageId: null });
    await show();
    expect(rows().map(labels)).toEqual([[], ["Sign in"]]);
  });

  it("never stands with a message that was answered since", async () => {
    says([asked(1), asked(2, { status: "answered" }), { id: uid(2) + ":reply", role: "bot", text: "Done.", createdAt: at }], { retryMessageId: uid(1), activity: "idle" });
    await show();
    expect(rows().map(labels)).toEqual([[]]);
  });

  it("says in the card that it didn't go out, never sends instead, and can be pressed again", async () => {
    says([asked(1)], { retryMessageId: uid(1) });
    await show();
    for (const [error, words] of [
      [new Error("Failed to fetch"), "Couldn’t retry. Try again."],
      [new ControlPlaneError(503, "unavailable", ""), "Couldn’t retry. Try again."],
      // Read again and still offered: "Refresh the conversation" was done already.
      [new ControlPlaneError(409, "bot_retry_stale", "This message can no longer be retried. Refresh the conversation."), "Couldn’t retry. Try again."],
      [new ControlPlaneError(422, "bot_model_unavailable", "Choose an available agent and model configuration."), "Choose an available agent and model configuration."],
    ] as const) {
      client.retryBotMessage.mockRejectedValueOnce(error);
      await pressRetry();
      await settle();
      expect(rows()[0]!.querySelector("[role='alert']")!.textContent).toBe(words);
      expect(labels(rows()[0])).toEqual(["Retry"]);
    }
    // The last one says that the model is gone: the choices are read again.
    expect(client.getBotOptions).toHaveBeenCalledTimes(2);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    takesRetry();
    await pressRetry();
    await settle();
    expect(rows()[0]!.querySelector("[role='alert']")).toBeNull();
    expect(host.querySelectorAll("[data-bot-user-message]")).toHaveLength(2);
  });

  it("drops what it said once another window's try is there", async () => {
    says([asked(1)], { retryMessageId: uid(1) });
    await show();
    client.retryBotMessage.mockRejectedValueOnce(new Error("Failed to fetch"));
    await pressRetry();
    await settle();
    says([asked(1), asked(2, { status: "working" })], { activity: "working", retryMessageId: null });
    await again();
    expect(rows()[0]!.textContent).toBe(UNKNOWN);
  });

  it.each([
    ["the answer is lost", new Error("Failed to fetch")],
    ["another window was first", new ControlPlaneError(409, "bot_retry_stale", "This request changed.")],
  ])("shows what really happened when %s", async (_name, error) => {
    says([asked(1)], { retryMessageId: uid(1) });
    await show();
    client.retryBotMessage.mockImplementation(async () => {
      says([asked(1), asked(2, { status: "working" })], { activity: "working", retryMessageId: null });
      throw error;
    });
    await pressRetry();
    await settle();
    expect(rows()[0]!.textContent).toBe(UNKNOWN);
    expect(host.querySelectorAll("[data-bot-user-message]")).toHaveLength(2);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("isn't offered twice when it was taken but the conversation can't be read", async () => {
    says([asked(1)], { retryMessageId: uid(1) });
    await show();
    client.retryBotMessage.mockImplementation(async () => {
      client.getBotMessages.mockRejectedValue(new Error("Failed to fetch"));
      return { id: uid(50), ordinal: 2, sentAt: at };
    });
    await pressRetry();
    await settle();
    expect(rows()[0]!.textContent).toBe(UNKNOWN);
  });

  it("leaves a keyboard in the writing field once the button is gone, unless it moved on", async () => {
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => { queueMicrotask(() => act(run)); return 1; });
    says([asked(1)], { retryMessageId: uid(1) });
    await show();
    takesRetry();
    buttons(rows()[0])[0]!.focus();
    await pressRetry();
    await settle();
    expect(document.activeElement).toBe(input());
  });
});

describe("where nothing can be done from the card", () => {
  it.each([
    ["Pro ended", { proRequired: true }],
    ["the Bot is archived", { lifecycle: "archived" }],
  ])("stays without buttons when %s", async (_name, patch) => {
    says([asked(1, { failureReason: "auth-required" })], { retryMessageId: uid(1), ...patch });
    await show();
    expect(rows()[0]!.textContent).toBe(REFUSED);
  });

  it("has none while a new message is on its way", async () => {
    says([asked(1, { failureReason: "auth-required" })], { retryMessageId: uid(1) });
    setBotDraft(key, "Something else.");
    await show();
    client.sendBotMessage.mockImplementation(() => new Promise(() => {}));
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-bot-send]")!.click(); });
    expect(host.querySelectorAll("[data-bot-user-message]")).toHaveLength(2);
    expect(rows()[0]!.textContent).toBe(REFUSED);
  });
});

it("is read out once by the conversation, and not again when that is read again", async () => {
  says([asked(1, { failureReason: "auth-required" })], { retryMessageId: uid(1) });
  await show();
  const card = rows()[0]!;
  expect(card.closest("[role='log']")).not.toBeNull();
  expect(card.closest("[role='log']")!.querySelector("[role='status'], [role='alert'], [aria-live]")).toBeNull();
  const changes: MutationRecord[] = [];
  const observer = new MutationObserver((records) => changes.push(...records));
  observer.observe(card.closest("[role='log']")!, { childList: true, characterData: true, attributes: true, subtree: true });
  // The same conversation, read again as new objects.
  page = JSON.parse(JSON.stringify(page));
  await again();
  expect(changes).toEqual([]);
  expect(rows()[0]).toBe(card);
  observer.disconnect();
});

describe("a service from before the named Retry", () => {
  it("sends the message again as a new one, as before", async () => {
    says([asked(1)]);
    setBotDraft(key, "Then look at the other checks.");
    client.sendBotMessage.mockResolvedValue({ receipt: { id: uid(50), ordinal: 2, sentAt: at } });
    await show();
    expect(sentence(rows()[0])).toBe(UNKNOWN);
    await pressRetry();
    await settle();
    expect(client.sendBotMessage.mock.calls.map((call) => call.slice(0, 3))).toEqual([[ORG, BOT, asked(1).text]]);
    expect(client.retryBotMessage).not.toHaveBeenCalled();
    expect(input().value).toBe("Then look at the other checks.");
  });

  it("offers none while a second message waits, as before", async () => {
    says([asked(1)], { queue: [waiting] });
    await show();
    expect(rows()[0]!.textContent).toBe(UNKNOWN);
  });
});
