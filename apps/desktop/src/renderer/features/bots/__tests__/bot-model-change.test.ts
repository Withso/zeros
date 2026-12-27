// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BOT = "22222222-2222-4222-8222-222222222222";
const ORG = "33333333-3333-4333-8333-333333333333";
const client = vi.hoisted(() => ({
  getBot: vi.fn(), getBotMessages: vi.fn(), getBotOptions: vi.fn(), listBots: vi.fn(async () => []),
  changeBotModel: vi.fn(), sendBotMessage: vi.fn(), performBotAction: vi.fn(), retryBotWake: vi.fn(), updateBotQueue: vi.fn(async () => {}),
  watchBot: vi.fn(() => () => {}),
}));
vi.mock("../../../platform/cloud-bots", () => client);
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...await original<typeof import("../../../shared/ui/primitives/elements")>(), toast,
}));

import type { BotOptions, BotProfile } from "../../../platform/cloud-bots";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { ControlPlaneError } from "../../team/control-plane";
import { AVATAR_COLORS } from "../avatar";
import { discardPendingSend } from "../bot-send";
import { BotView } from "../bot-view";
import { botKey, clearBotsScope } from "../bots-data";
import { setBotDraft } from "../bots-nav";

const scope = { userId: "user", organizationId: ORG };
const key = botKey(scope, BOT);
const levels = ["low", "medium", "high"];
const OPTIONS: BotOptions = {
  modelChange: true,
  agents: [
    { id: "claude", defaultModel: "claude-opus-5-5", models: [
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", effortLevels: levels, defaultEffort: "high", supportsFast: true },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", effortLevels: levels, defaultEffort: "medium", supportsFast: false },
    ] },
    { id: "cursor", defaultModel: "auto", models: [{ id: "auto", label: "Auto", effortLevels: [], defaultEffort: null, supportsFast: false }] },
  ],
};
const profile: BotProfile = {
  id: BOT, name: "Scout", avatar: { version: 1, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" },
  revision: 4, updatedAt: "2026-12-18T10:00:00.000Z", createdAt: "2026-12-18T10:00:00.000Z", lifecycle: "active", activity: "sleeping",
  organizationId: ORG, ownerUserId: "user", projectId: null, instructions: null, agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false,
};
const history = (patch = {}) => ({ messages: [], nextAfter: null, queue: [], lifecycle: "active", activity: "sleeping", recovery: null, ...patch });

let host: HTMLDivElement;
let root: Root;
let saved: BotProfile;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of [...Object.values(client), toast.error]) fn.mockClear();
  clearBotsScope(scope);
  discardPendingSend(key);
  setBotDraft(key, "");
  saved = profile;
  client.getBot.mockImplementation(async () => saved);
  client.getBotOptions.mockResolvedValue(OPTIONS);
  client.getBotMessages.mockResolvedValue(history());
  client.changeBotModel.mockImplementation(async (_org: string, _id: string, change: { expectedRevision: number }) => {
    const { expectedRevision, ...choice } = change;
    return (saved = { ...saved, ...choice, revision: expectedRevision + 1 } as BotProfile);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve(); });
const show = async () => {
  act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
    scope, summary: profile, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(), onGone: vi.fn(),
  }))));
  await settle();
};
const pill = () => host.querySelector<HTMLElement>("[data-bot-model-pill]")!;
const trigger = () => host.querySelector<HTMLButtonElement>("[data-bot-model-trigger]");
const press = (target: Element, name: string) =>
  act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const open = async () => { await press(trigger()!, "Enter"); await settle(); };
const row = (name: string) => document.querySelector<HTMLElement>(`[data-bot-model-row='${name}']`)!;
const pick = async (name: string, selector: string) => {
  await press(row(name), "ArrowRight");
  await settle();
  act(() => { document.querySelector<HTMLElement>(selector)!.click(); });
  await settle();
};
const type = (text: string) => act(() => {
  const input = host.querySelector<HTMLTextAreaElement>("[data-bot-input]")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("changing a Bot's model in the writing field", () => {
  it("saves the choice for the next message, sends nothing and keeps the typed text", async () => {
    await show();
    type("Check the refunds");
    await open();
    await pick("model", "[data-bot-model='claude-haiku-5-5']");
    expect(client.changeBotModel.mock.calls).toEqual([[ORG, BOT, { expectedRevision: 4, agent: "claude", model: "claude-haiku-5-5", effort: "high", fast: false }]]);
    expect(pill().textContent).toContain("Haiku 5.5 High");
    expect(host.querySelector<HTMLTextAreaElement>("[data-bot-input]")!.value).toBe("Check the refunds");
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(client.performBotAction).not.toHaveBeenCalled();
  });

  it("offers only the Bot's own agent", async () => {
    await show();
    await open();
    await press(row("agent"), "ArrowRight");
    await settle();
    expect([...document.querySelectorAll("[data-bot-agent]")].map((entry) => entry.getAttribute("data-bot-agent"))).toEqual(["claude"]);
  });

  it("saves a second choice after the first, against the revision the first one made", async () => {
    let finish!: () => void;
    client.changeBotModel.mockImplementationOnce((_org: string, _id: string, change: { expectedRevision: number }) => new Promise((resolve) => {
      finish = () => { const { expectedRevision, ...choice } = change; resolve(saved = { ...saved, ...choice, revision: expectedRevision + 1 } as BotProfile); };
    }));
    await show();
    await open();
    const fast = () => document.querySelector<HTMLElement>("[data-bot-fast]")!;
    act(() => fast().click());
    await settle();
    expect(pill().textContent).toContain("Fast");
    await pick("effort", "[data-bot-effort='low']");
    expect(client.changeBotModel).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await settle();
    expect(client.changeBotModel.mock.calls.map(([, , change]) => change)).toEqual([
      { expectedRevision: 4, agent: "claude", model: "claude-opus-5-5", effort: "high", fast: true },
      { expectedRevision: 5, agent: "claude", model: "claude-opus-5-5", effort: "low", fast: true },
    ]);
    expect(pill().textContent).toContain("Opus 5.5 Low Fast");
  });

  it("never overwrites a change made in another window: it shows that one and says so", async () => {
    await show();
    client.changeBotModel.mockRejectedValue(new ControlPlaneError(409, "bot_revision_conflict", "This Bot changed. Reload it before continuing."));
    saved = { ...profile, model: "claude-haiku-5-5", effort: "low", revision: 9 };
    await open();
    await pick("effort", "[data-bot-effort='medium']");
    expect(client.changeBotModel).toHaveBeenCalledTimes(1);
    expect(pill().textContent).toContain("Haiku 5.5 Low");
    expect(toast.error.mock.calls).toEqual([["Scout changed. Check it and try again."]]);
  });

  it("goes back to the saved model and reads the choices again when a model is gone", async () => {
    await show();
    client.changeBotModel.mockRejectedValue(new ControlPlaneError(422, "bot_model_unavailable", "Choose an available agent and model configuration."));
    const reads = client.getBotOptions.mock.calls.length;
    await open();
    await pick("model", "[data-bot-model='claude-haiku-5-5']");
    expect(pill().textContent).toContain("Opus 5.5 High");
    expect(client.getBotOptions.mock.calls.length).toBeGreaterThan(reads);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  describe("a message sent right after a choice", () => {
    const input = () => host.querySelector<HTMLTextAreaElement>("[data-bot-input]")!;
    const chooseThenSend = async () => {
      let answer!: { save: () => void; refuse: (error: Error) => void };
      client.changeBotModel.mockImplementationOnce((_org: string, _id: string, change: { expectedRevision: number }) => new Promise((resolve, reject) => {
        const { expectedRevision, ...choice } = change;
        answer = { save: () => resolve(saved = { ...saved, ...choice, revision: expectedRevision + 1 } as BotProfile), refuse: reject };
      }));
      client.sendBotMessage.mockResolvedValue({ messageId: "77777777-7777-4777-8777-777777777777" });
      await show();
      type("Check the refunds");
      await open();
      await pick("effort", "[data-bot-effort='low']");
      await press(input(), "Enter");
      await press(input(), "Enter");
      await settle();
      expect(client.sendBotMessage).not.toHaveBeenCalled();
      expect(input().value).toBe("Check the refunds");
      return answer;
    };

    it("goes once, after the choice is saved", async () => {
      const answer = await chooseThenSend();
      await act(async () => answer.save());
      await settle();
      expect(client.sendBotMessage).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(client.sendBotMessage.mock.calls[0])).toContain("Check the refunds");
      expect(input().value).toBe("");
    });

    it("stays in the field when the choice is refused", async () => {
      const answer = await chooseThenSend();
      await act(async () => answer.refuse(new ControlPlaneError(409, "bot_revision_conflict", "This Bot changed. Reload it before continuing.")));
      await settle();
      expect(client.sendBotMessage).not.toHaveBeenCalled();
      expect(input().value).toBe("Check the refunds");
      expect(toast.error).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ["an answer runs", history({ activity: "working" })],
    ["it wakes", history({ activity: "waking" })],
    ["a message waits", history({ queue: [{ id: "66666666-6666-4666-8666-666666666666", text: "Next", revision: 1, editing: false }] })],
    ["it is paused", history({ lifecycle: "paused" })],
  ])("keeps the name but no menu while %s", async (_name, page) => {
    client.getBotMessages.mockResolvedValue(page);
    await show();
    expect(pill().textContent).toContain("Opus 5.5 High");
    expect(trigger()!.disabled).toBe(true);
  });

  describe("a Bot that didn't wake", () => {
    const REQUEST = "88888888-8888-4888-8888-888888888888";
    const unanswered = { id: REQUEST, role: "user", text: "Check the refunds", createdAt: profile.updatedAt, status: "failed", failureReason: "wake_failed" };
    const waiting = { id: "66666666-6666-4666-8666-666666666666", text: "Then taxes", revision: 1, editing: false };
    const failedWake = (queue: unknown[] = []) =>
      history({ activity: "failed", failureReason: "wake_failed", recovery: "restart", messages: [unanswered], queue });
    const card = () => host.querySelector("[data-bot-pending='wake']");
    const retry = async () => { act(() => { card()!.querySelector<HTMLButtonElement>("[data-bot-pending-action='retry']")!.click(); }); await settle(); };
    // As the service does: Retry needs the revision the model change made, and names the request it sends.
    beforeEach(() => {
      client.getBotMessages.mockResolvedValue(failedWake());
      client.retryBotWake.mockImplementation(async (_org: string, _id: string, revision: number, messageId: string) => {
        if (revision !== saved.revision || messageId !== REQUEST) throw new ControlPlaneError(409, "bot_revision_conflict", "This Bot changed. Reload it before continuing.");
        saved = { ...saved, revision: saved.revision + 1 };
        client.getBotMessages.mockResolvedValue(history({ activity: "waking", messages: [{ ...unanswered, status: "waking", failureReason: undefined }] }));
      });
    });

    it("can get another model, which Retry then uses for the same request", async () => {
      await show();
      expect(trigger()!.disabled).toBe(false);
      await open();
      await pick("model", "[data-bot-model='claude-haiku-5-5']");
      expect(pill().textContent).toContain("Haiku 5.5 High");
      expect(card()!.textContent).toContain("Check the refunds");
      expect(client.retryBotWake).not.toHaveBeenCalled();
      await retry();
      expect(client.retryBotWake.mock.calls).toEqual([[ORG, BOT, 5, REQUEST]]);
      expect(card()).toBeNull();
      expect(pill().textContent).toContain("Haiku 5.5 High");
      expect(client.sendBotMessage).not.toHaveBeenCalled();
      expect(client.performBotAction).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("keeps its model while a message waits", async () => {
      client.getBotMessages.mockResolvedValue(failedWake([waiting]));
      await show();
      expect(card()!.textContent).toContain("Then taxes");
      expect(pill().textContent).toContain("Opus 5.5 High");
      expect(trigger()!.disabled).toBe(true);
    });

    it.each([
      ["waits for a choice still on its way", true],
      ["doesn't start the Bot with a model that was refused", false],
    ])("on Retry %s", async (_name, accepted) => {
      let answer!: () => void;
      client.changeBotModel.mockImplementationOnce((_org: string, _id: string, change: { expectedRevision: number }) => new Promise((resolve, reject) => {
        const { expectedRevision, ...choice } = change;
        answer = () => accepted
          ? resolve(saved = { ...saved, ...choice, revision: expectedRevision + 1 } as BotProfile)
          : reject(new ControlPlaneError(422, "bot_model_unavailable", "Choose an available agent and model configuration."));
      }));
      await show();
      await open();
      await pick("model", "[data-bot-model='claude-haiku-5-5']");
      await retry();
      expect(client.retryBotWake).not.toHaveBeenCalled();
      expect(trigger()!.disabled).toBe(true);
      await act(async () => answer());
      await settle();
      expect(client.retryBotWake.mock.calls).toEqual(accepted ? [[ORG, BOT, 5, REQUEST]] : []);
      expect(toast.error).toHaveBeenCalledTimes(accepted ? 0 : 1);
      if (accepted) expect(card()).toBeNull();
      else {
        expect(card()!.textContent).toContain("Check the refunds");
        expect(trigger()!.disabled).toBe(false);
        await retry();
        expect(client.retryBotWake.mock.calls).toEqual([[ORG, BOT, 4, REQUEST]]);
      }
    });
  });

  it("can change before a lost machine is recovered", async () => {
    client.getBotMessages.mockResolvedValue(history({ activity: "failed", recovery: "replace" }));
    await show();
    expect(trigger()!.disabled).toBe(false);
  });

  it.each([
    ["an older service doesn't offer it", { agents: OPTIONS.agents }],
    ["the Bot's agent isn't connected any more", { ...OPTIONS, agents: [OPTIONS.agents[1]!] }],
  ])("stays a name without a menu when %s", async (_name, options) => {
    client.getBotOptions.mockResolvedValue(options);
    await show();
    expect(pill().textContent).toContain("Opus 5.5 High");
    expect(trigger()).toBeNull();
  });
});
