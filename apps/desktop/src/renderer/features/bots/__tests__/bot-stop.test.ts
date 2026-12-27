// @vitest-environment jsdom
// Stop waits for the machine. The stand-in below answers as the service does:
// a Stop is known first and confirmed later, each one makes the next revision,
// and one that names another revision, or finds nothing running, is refused.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BOT = "22222222-2222-4222-8222-222222222222";
const ORG = "33333333-3333-4333-8333-333333333333";
const FIRST = "44444444-4444-4444-8444-444444444441";
const NEXT = "44444444-4444-4444-8444-444444444442";
const client = vi.hoisted(() => ({
  getBot: vi.fn(), getBotMessages: vi.fn(), watchBot: vi.fn(), updateBotQueue: vi.fn(), removeBotQueueItem: vi.fn(),
  sendBotQueueItem: vi.fn(), performBotAction: vi.fn(), retryBotWake: vi.fn(), getBotFile: vi.fn(), getBotResult: vi.fn(),
  sendBotMessage: vi.fn(), listBots: vi.fn(), getBotOptions: vi.fn(), updateBot: vi.fn(),
}));
vi.mock("../../../platform/cloud-bots", () => client);
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...await original<typeof import("../../../shared/ui/primitives/elements")>(), toast,
}));
vi.mock("../../../platform/cloud-github-levels", () => ({ getCloudProjects: vi.fn(async () => ({ projects: [] })) }));

import type { BotLifecycle, BotMessage, BotQueueItem, BotSummary } from "../../../platform/cloud-bots";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { ControlPlaneError } from "../../team/control-plane";
import { AVATAR_COLORS } from "../avatar";
import { BotView } from "../bot-view";
import { discardPendingSend } from "../bot-send";
import { botHistoryCache, botKey, botProfileCache, clearBotsScope } from "../bots-data";
import { setBotDraft } from "../bots-nav";

const scope = { userId: "user", organizationId: ORG };
const summary: BotSummary = {
  id: BOT, name: "Scout", avatar: { version: 1, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" },
  revision: 4, updatedAt: "2026-12-27T10:00:00.000Z", lifecycle: "active", activity: "working",
};
const request = (id: string, text: string): BotMessage => ({ id, role: "user", text, createdAt: summary.updatedAt, status: "working" });

let server: { revision: number; lifecycle: BotLifecycle; messages: BotMessage[]; queue: BotQueueItem[]; older: boolean; proRequired?: boolean };
/** What happens to the next Stop's request or answer. */
let faults: ("never arrived" | "answer lost" | number)[];
let reachable: boolean;
let changed: () => void;
const running = () => server.messages.find((message) => message.status === "working");
const edit = (id: string, patch: Partial<BotMessage>) => {
  server.messages = server.messages.map((message) => (message.id === id ? { ...message, ...patch } : message));
};
function stop(revision: number) {
  const fault = faults.shift();
  if (fault === "never arrived") throw new TypeError("Failed to fetch");
  if (typeof fault === "number") throw new ControlPlaneError(fault, "internal", "The service said no");
  if (revision !== server.revision) throw new ControlPlaneError(409, "bot_revision_conflict", "This Bot changed. Reload it before saving.");
  const message = running();
  if (!message) throw new ControlPlaneError(409, "bot_lifecycle_conflict", "This action no longer applies.");
  server.revision++;
  // An older service says "cancelled" as soon as it knows of the Stop.
  edit(message.id, server.older ? { status: "cancelled" } : { stopPending: true });
  if (fault === "answer lost") throw new TypeError("Failed to fetch");
}
/** The machine confirms the Stop. */
const confirm = (id = FIRST) => edit(id, { status: "cancelled", stopPending: undefined });
const dispatch = (id: string, text: string) => { server.messages = [...server.messages, request(id, text)]; server.revision++; };

let host: HTMLDivElement;
let root: Root;
let cards: number;
let observer: MutationObserver;
const settle = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
const pass = async (ms: number) => {
  for (let left = ms; left > 0; left -= 250) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(250, left)); });
    await settle();
  }
};
const hint = async () => { act(() => changed()); await settle(); };
const find = <T extends HTMLElement>(selector: string) => host.querySelector<T>(selector);
const card = () => find("[data-bot-pending='stop']");
const line = () => find("[data-bot-activity-label]")?.textContent ?? null;
const stopButton = () => find<HTMLButtonElement>("[data-bot-stop]");
const click = async (element: HTMLElement | null) => { act(() => element!.click()); await settle(); };
const checkAgain = () => click(find("[data-bot-pending='stop'] [data-bot-pending-action='check']"));
const revisions = () => client.performBotAction.mock.calls.map((call) => call[3]);
const open = async (active = true) => {
  act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
    scope, summary: { ...summary, lifecycle: server.lifecycle }, active, onOpenGeneral: vi.fn(), onReconnect: vi.fn(), onGone: vi.fn(),
  }))));
  await settle();
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  toast.mockReset();
  toast.error.mockReset();
  server = { revision: 4, lifecycle: "active", messages: [request(FIRST, "Why did checkout time out?")], queue: [], older: false };
  faults = [];
  reachable = true;
  clearBotsScope(scope);
  botHistoryCache.clear();
  botProfileCache.clear();
  discardPendingSend(botKey(scope, BOT));
  setBotDraft(botKey(scope, BOT), "");
  client.getBot.mockReset().mockImplementation(async () => {
    if (!reachable) throw new TypeError("Failed to fetch");
    return {
      ...summary, lifecycle: server.lifecycle, revision: server.revision, activity: running() ? "working" : "idle",
      organizationId: ORG, ownerUserId: "user", projectId: null, instructions: null,
      agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false, createdAt: summary.updatedAt,
    };
  });
  client.getBotMessages.mockReset().mockImplementation(async () => {
    if (!reachable) throw new TypeError("Failed to fetch");
    return {
      proRequired: server.proRequired, messages: server.messages, nextAfter: null, queue: server.queue, lifecycle: server.lifecycle,
      activity: running() ? "working" : "idle", recovery: null,
    };
  });
  client.watchBot.mockReset().mockImplementation((_org: string, _id: string, listener: () => void) => { changed = listener; return () => {}; });
  client.performBotAction.mockReset().mockImplementation(async (_org: string, _id: string, action: string, revision: number) => {
    if (action === "stop") stop(revision);
  });
  client.sendBotMessage.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  // Counts every time the card appears, even for a moment between two checks.
  cards = 0;
  observer = new MutationObserver((records) => {
    for (const node of records.flatMap((record) => [...record.addedNodes])) {
      if (node instanceof Element && (node.matches("[data-bot-pending='stop']") || node.querySelector("[data-bot-pending='stop']"))) cards++;
    }
  });
  observer.observe(host, { childList: true, subtree: true });
});

afterEach(() => {
  observer.disconnect();
  act(() => root.unmount());
  host.remove();
  clearBotsScope(scope);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a normal Stop", () => {
  it("waits on its own button and never shows the card, not even for a moment", async () => {
    await open();
    expect(line()).toBe("Working");
    await click(stopButton());
    expect(revisions()).toEqual([4]);
    expect(server.messages[0]!.stopPending).toBe(true);
    expect(line()).toBe("Stopping");
    expect(stopButton()!.disabled || stopButton()!.getAttribute("aria-busy") === "true").toBe(true);
    await pass(900);
    confirm();
    await hint();
    expect(line()).toBeNull();
    expect(stopButton()).toBeNull();
    expect(find("[data-bot-turn-outcome]")?.textContent).toContain("Stopped");
    await pass(30_000);
    expect(cards).toBe(0);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("asks only once however often it is pressed", async () => {
    await open();
    act(() => { stopButton()!.click(); stopButton()!.click(); });
    await settle();
    expect(revisions()).toEqual([4]);
  });

  it("looks once more before it calls a Stop unconfirmed, so a missed change shows no card", async () => {
    await open();
    await click(stopButton());
    await pass(1_000);
    confirm();
    await pass(30_000);
    expect(cards).toBe(0);
    expect(line()).toBeNull();
  });

  it("ends when the request finished before the Stop reached it", async () => {
    await open();
    await click(stopButton());
    edit(FIRST, { status: "answered", stopPending: undefined });
    await hint();
    await pass(30_000);
    expect(cards).toBe(0);
    expect(line()).toBeNull();
  });

  it("follows the stopped request, not the newest", async () => {
    await open();
    await click(stopButton());
    confirm();
    dispatch(NEXT, "Also check refunds");
    await hint();
    expect(line()).toBe("Working");
    await pass(30_000);
    expect(cards).toBe(0);
    // Stop on the next request is a new Stop, at the revision on screen now.
    await click(stopButton());
    expect(revisions()).toEqual([4, 6]);
    expect(line()).toBe("Stopping");
  });

  it("learns which request it stopped when the conversation wasn't there yet", async () => {
    reachable = false;
    await open();
    reachable = true;
    await click(stopButton());
    expect(revisions()).toEqual([4]);
    expect(line()).toBe("Stopping");
    confirm();
    dispatch(NEXT, "Also check refunds");
    await hint();
    expect(line()).toBe("Working");
    await pass(30_000);
    expect(cards).toBe(0);
  });

  it("ends at once with an older service, which never says that a Stop waits", async () => {
    server.older = true;
    await open();
    await click(stopButton());
    expect(line()).toBeNull();
    await pass(30_000);
    expect(cards).toBe(0);
  });
});

describe("a Stop that isn't confirmed", () => {
  it("says so after ten seconds, blocks Send and keeps the draft", async () => {
    server.queue = [{ id: "66666666-6666-4666-8666-666666666666", text: "Check refunds", revision: 1, editing: false }];
    await open();
    await click(stopButton());
    await pass(9_750);
    expect(card()).toBeNull();
    await pass(500);
    expect(card()?.textContent).toContain("Stop not confirmed");
    expect(card()?.textContent).toContain("Check again");
    expect(card()?.textContent).toContain("Check refunds");
    expect(line()).toBeNull();
    expect(stopButton()).toBeNull();
    const input = find<HTMLTextAreaElement>("[data-bot-input]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Then compare them");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(find<HTMLButtonElement>("[data-bot-send]")!.disabled).toBe(true);
    for (const metaKey of [false, true]) {
      act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey, bubbles: true, cancelable: true })); });
      await settle();
    }
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(input.value).toBe("Then compare them");
    // Confirmed at last, without a press.
    confirm();
    await hint();
    expect(card()).toBeNull();
    expect(find<HTMLButtonElement>("[data-bot-send]")!.disabled).toBe(false);
  });

  it("keeps Check again available when Pro ends and blocks Send after Stop is confirmed", async () => {
    faults = ["never arrived"];
    await open();
    await click(stopButton());
    server.proRequired = true;
    await pass(10_250);
    const send = () => find<HTMLButtonElement>("[data-bot-send]")!;
    expect(card()?.textContent).toContain("Stop not confirmed");
    expect(send().getAttribute("aria-description")).toContain("Stop not confirmed");
    await checkAgain();
    expect(revisions()).toEqual([4, 4]);
    confirm();
    await hint();
    expect(card()).toBeNull();
    expect(send().getAttribute("aria-description")).toContain("Cloud workspaces need Pro");
    expect(send().disabled).toBe(true);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
  });

  it("only reads on Check again while the service knows of the Stop", async () => {
    await open();
    await click(stopButton());
    await pass(10_250);
    const reads = client.getBotMessages.mock.calls.length;
    await checkAgain();
    expect(client.getBotMessages.mock.calls.length).toBeGreaterThan(reads);
    expect(card()).not.toBeNull();
    confirm();
    await checkAgain();
    expect(card()).toBeNull();
    expect(revisions()).toEqual([4]);
  });

  it("keeps waiting when the answer was lost but the Stop arrived", async () => {
    faults = ["answer lost"];
    await open();
    await click(stopButton());
    expect(line()).toBe("Stopping");
    expect(toast.error).not.toHaveBeenCalled();
    await pass(1_000);
    confirm();
    await hint();
    await pass(30_000);
    expect(cards).toBe(0);
    expect(revisions()).toEqual([4]);
  });

  it("asks again at the first revision when the Stop never arrived, and waits again", async () => {
    faults = ["never arrived"];
    await open();
    await click(stopButton());
    await pass(10_250);
    expect(card()).not.toBeNull();
    await checkAgain();
    expect(revisions()).toEqual([4, 4]);
    expect(card()).toBeNull();
    expect(line()).toBe("Stopping");
    await pass(1_000);
    confirm();
    await hint();
    await pass(30_000);
    expect(cards).toBe(1);
    expect(line()).toBeNull();
  });

  it("never stops the next request: a refused Stop is read again, not sent at a newer revision", async () => {
    faults = ["never arrived"];
    await open();
    await click(stopButton());
    await pass(10_250);
    // Something else moved the Bot on; the request still runs.
    server.revision = 9;
    await checkAgain();
    expect(revisions()).toEqual([4, 4]);
    expect(running()?.stopPending).toBeUndefined();
    expect(toast.error).toHaveBeenCalledWith("Scout changed. Check it and try again.");
    expect(card()).toBeNull();
    expect(line()).toBe("Working");
    await pass(30_000);
    expect(revisions()).toEqual([4, 4]);
  });

  it("asks nothing again when the request is over by then", async () => {
    faults = ["never arrived"];
    await open();
    await click(stopButton());
    await pass(10_250);
    edit(FIRST, { status: "answered" });
    dispatch(NEXT, "Also check refunds");
    await checkAgain();
    expect(revisions()).toEqual([4]);
    expect(running()?.id).toBe(NEXT);
    expect(running()?.stopPending).toBeUndefined();
    expect(card()).toBeNull();
    expect(line()).toBe("Working");
  });

  it("stays when Check again can't read anything", async () => {
    await open();
    await click(stopButton());
    await pass(10_250);
    reachable = false;
    await checkAgain();
    expect(card()).not.toBeNull();
    expect(revisions()).toEqual([4]);
  });

  it("proves nothing from an older service that still shows the request running", async () => {
    server.older = true;
    faults = ["never arrived"];
    await open();
    await click(stopButton());
    await pass(10_250);
    expect(card()).not.toBeNull();
    await checkAgain();
    expect(revisions()).toEqual([4, 4]);
    expect(card()).toBeNull();
    expect(line()).toBeNull();
  });
});

describe("a Stop this window didn't make, or left behind", () => {
  it("waits for a Stop from another device or before a reload, and never sends one for it", async () => {
    edit(FIRST, { stopPending: true });
    await open();
    expect(line()).toBe("Stopping");
    await pass(9_750);
    expect(card()).toBeNull();
    await pass(500);
    await checkAgain();
    expect(card()).not.toBeNull();
    confirm();
    await checkAgain();
    expect(card()).toBeNull();
    expect(client.performBotAction).not.toHaveBeenCalled();
  });

  it("reads first when the owner comes back after the wait, so a confirmed Stop shows no card", async () => {
    await open();
    await click(stopButton());
    await open(false);
    await pass(60_000);
    confirm();
    await open(true);
    await pass(30_000);
    expect(cards).toBe(0);
    expect(line()).toBeNull();
  });

  it("still says so when the owner comes back and it never was confirmed", async () => {
    await open();
    await click(stopButton());
    act(() => root.render(createElement("div")));
    await pass(60_000);
    expect(cards).toBe(0);
    await open();
    expect(card()).toBeNull();
    await pass(2_250);
    expect(card()).not.toBeNull();
  });
});

describe("a Stop the service refuses", () => {
  it("says so and offers Stop again", async () => {
    faults = [400];
    await open();
    await click(stopButton());
    expect(toast.error).toHaveBeenCalledWith("The service said no");
    expect(line()).toBe("Working");
    await click(stopButton());
    expect(revisions()).toEqual([4, 4]);
    expect(line()).toBe("Stopping");
  });

  it("asks to look again when the Bot changed, and takes the new revision only for a new press", async () => {
    await open();
    server.revision = 7;
    await click(stopButton());
    expect(revisions()).toEqual([4]);
    expect(toast.error).toHaveBeenCalledWith("Scout changed. Check it and try again.");
    await click(stopButton());
    expect(revisions()).toEqual([4, 7]);
    expect(line()).toBe("Stopping");
  });
});

describe("a Bot that isn't active", () => {
  it("covers an archived Bot with no Stop card", async () => {
    server.lifecycle = "archived";
    edit(FIRST, { stopPending: true });
    await open();
    await pass(30_000);
    expect(cards).toBe(0);
    expect(find("[data-bot-restore]")).not.toBeNull();
  });

  it("says that a paused Bot finishes its request first, and Paused once it is over", async () => {
    server.lifecycle = "paused";
    await open();
    expect(find("[data-bot-paused]")?.textContent).toContain("Pauses after this request");
    expect(line()).toBe("Working");
    expect(stopButton()).not.toBeNull();
    edit(FIRST, { status: "answered" });
    await hint();
    expect(find("[data-bot-paused]")?.textContent).toContain("Paused");
    expect(find("[data-bot-paused]")?.textContent).not.toContain("request");
  });
});
