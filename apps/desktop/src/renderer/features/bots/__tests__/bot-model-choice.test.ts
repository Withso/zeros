// @vitest-environment jsdom
// Each message goes out with the model the writing field showed. The stand-in
// follows the service: a key belongs to its text and its model, only the first
// waiting message can be sent, only a held one takes another model, and a
// refused send saves nothing.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BOT = "22222222-2222-4222-8222-222222222222";
const OTHER_BOT = "22222222-2222-4222-8222-333333333333";
const ORG = "33333333-3333-4333-8333-333333333333";
const client = vi.hoisted(() => ({
  getBot: vi.fn(), getBotMessages: vi.fn(), getBotOptions: vi.fn(), listBots: vi.fn(async () => []),
  sendBotMessage: vi.fn(), sendBotQueueItem: vi.fn(), updateBotQueue: vi.fn(), removeBotQueueItem: vi.fn(),
  performBotAction: vi.fn(), retryBotWake: vi.fn(), getBotFile: vi.fn(), watchBot: vi.fn(() => () => {}),
}));
vi.mock("../../../platform/cloud-bots", () => client);
const connections = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../../settings/cloud-provider-connection", async (original) => ({
  ...await original<typeof import("../../settings/cloud-provider-connection")>(),
  readCloudOrganizationConnections: connections.read,
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...await original<typeof import("../../../shared/ui/primitives/elements")>(), toast,
}));

import type { BotMessage, BotOptions, BotProfile, BotQueueItem } from "../../../platform/cloud-bots";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { clearCloudProviderConnections, cloudOrganizationConnectionsCache } from "../../settings/cloud-provider-connection";
import { subscribeProviderSettingsTab, subscribeUserSettingsSection } from "../../settings/settings-navigation";
import { settingsOwnerKey } from "../../settings/settings-scope";
import { ControlPlaneError } from "../../team/control-plane";
import { AVATAR_COLORS } from "../avatar";
import { discardPendingSend, pendingSend } from "../bot-send";
import { BotView } from "../bot-view";
import { botKey, clearBotsScope, leaveBotsScope, refreshBot } from "../bots-data";
import type { ModelChoice } from "../bots-model";
import { botPick, setBotDraft, setBotPick } from "../bots-nav";

const scope = { userId: "user", organizationId: ORG };
const key = botKey(scope, BOT);
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const time = "2026-12-18T10:00:00.000Z";
const levels = ["low", "medium", "high"];
const claude: BotOptions["agents"][number] = { id: "claude", defaultModel: "claude-opus-5-5", models: [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", effortLevels: [...levels, "max"], defaultEffort: "high", supportsFast: true },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", effortLevels: levels, defaultEffort: "medium", supportsFast: false },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", effortLevels: levels, defaultEffort: "medium", supportsFast: false },
] };
const cursor: BotOptions["agents"][number] = { id: "cursor", defaultModel: "default", models: [
  { id: "default", label: "Auto", effortLevels: [], defaultEffort: null, supportsFast: false },
] };
const OPUS: ModelChoice = { agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false };
const SONNET: ModelChoice = { ...OPUS, model: "claude-sonnet-5-5" };
const HAIKU: ModelChoice = { ...OPUS, model: "claude-haiku-5-5" };
const AUTO: ModelChoice = { agent: "cursor", model: "default", effort: null, fast: false };
const connected = (...providers: string[]) => ({
  credentials: [],
  connections: ["claude", "codex", "cursor"].map((provider) => ({
    provider, revision: 1, credentialId: null, models: [], connected: providers.includes(provider),
  })),
});
const without = (...gone: string[]): BotOptions["agents"][number] => {
  const models = claude.models.filter((model) => !gone.includes(model.id));
  return { ...claude, models, defaultModel: models[0]!.id };
};

const waits = (n: number, choice: ModelChoice | null, patch: Partial<BotQueueItem> = {}): BotQueueItem =>
  ({ id: uid(n), text: `Waiting ${n}`, revision: 1, editing: false, choice, blockedReason: null, ...patch });
const own = (n: number, choice?: ModelChoice, patch: Partial<BotMessage> = {}): BotMessage =>
  ({ id: uid(n), role: "user", text: `Request ${n}`, createdAt: time, status: "answered", ...(choice ? { choice } : {}), ...patch });
const reply = (n: number): BotMessage => ({ id: `${uid(n)}:reply`, role: "bot", text: `Answer ${n}`, createdAt: time });

interface Server {
  bot: BotProfile;
  options: BotOptions;
  queue: BotQueueItem[];
  messages: BotMessage[];
  page: Record<string, unknown>;
  taken: Map<string, { asked: string; answer: unknown }>;
  /** The next send is refused with this. */
  refuse: Error | null;
  /** The next send arrives, its answer doesn't. */
  loseAnswer: boolean;
  /** How many reads are held back. */
  hold: Promise<void> | null;
}
let server: Server;
let count: number;
const refused = (status: number, code: string) => new ControlPlaneError(status, code, `The service said ${code}`);
const choiceOf = ({ agent, model, effort, fast }: ModelChoice): ModelChoice => ({ agent, model, effort, fast });
const check = (choice: ModelChoice) => {
  const model = server.options.agents.find((entry) => entry.id === choice.agent)?.models.find((entry) => entry.id === choice.model);
  if (!model || (choice.effort !== null && !model.effortLevels.includes(choice.effort)) || (choice.fast && !model.supportsFast) ||
      (choice.agent !== server.bot.agent && !server.options.agentChange)) throw refused(422, "bot_model_unavailable");
};

const start = () => {
  count = 500;
  server = {
    bot: {
      id: BOT, name: "Scout", avatar: { version: 1, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" },
      revision: 4, updatedAt: time, createdAt: time, lifecycle: "active", activity: "idle",
      organizationId: ORG, ownerUserId: "user", projectId: null, instructions: null, ...OPUS,
    },
    options: { modelChange: true, agents: [claude, cursor] },
    queue: [], messages: [], page: {}, taken: new Map(), refuse: null, loseAnswer: false, hold: null,
  };
  client.getBot.mockImplementation(async (_org: string, id: string) => { await server.hold; return { ...server.bot, id }; });
  client.getBotOptions.mockImplementation(async () => server.options);
  client.getBotMessages.mockImplementation(async () => {
    await server.hold;
    return { messages: [...server.messages], queue: [...server.queue], nextAfter: null, recovery: null,
      lifecycle: server.bot.lifecycle, activity: server.bot.activity, ...server.page };
  });
  client.sendBotMessage.mockImplementation(async (_org: string, _id: string, text: string, sendKey: string, choice?: ModelChoice) => {
    const asked = JSON.stringify([text, choice ?? null]), before = server.taken.get(sendKey);
    if (before && before.asked !== asked) throw refused(409, "idempotency_conflict");
    if (before) return before.answer;
    if (server.refuse) { const error = server.refuse; server.refuse = null; throw error; }
    const next = choice ?? choiceOf(server.bot);
    check(next);
    const id = uid(count++);
    const older = !server.options.modelChange;
    let answer: unknown;
    if (server.queue.length || server.bot.activity === "working") {
      const queued = { id, text, revision: 1, editing: false, ...(older ? {} : { choice: next, blockedReason: null }) };
      server.queue.push(queued as BotQueueItem);
      answer = { queued };
    } else {
      Object.assign(server.bot, next, { revision: server.bot.revision + 1, activity: "working" });
      server.messages.push({ id, role: "user", text, createdAt: time, status: "working", ...(older ? {} : { choice: next }) });
      answer = { receipt: { id, ordinal: 1, sentAt: time } };
    }
    server.taken.set(sendKey, { asked, answer });
    if (server.loseAnswer) { server.loseAnswer = false; throw new TypeError("fetch failed"); }
    return answer;
  });
  client.sendBotQueueItem.mockImplementation(async (_org: string, _id: string, itemId: string, revision: number, choice?: ModelChoice) => {
    const head = server.queue[0];
    if (!head || head.id !== itemId || head.revision !== revision || (choice && head.blockedReason !== "model_unavailable")) throw refused(409, "bot_queue_conflict");
    const next = choice ?? head.choice ?? choiceOf(server.bot);
    try { check(next); } catch (error) { server.queue[0] = { ...head, blockedReason: "model_unavailable" }; throw error; }
    server.queue.shift();
    Object.assign(server.bot, next, { revision: server.bot.revision + 1, activity: "working" });
    server.messages.push({ id: head.id, role: "user", text: head.text, createdAt: time, status: "working", choice: next });
  });
  client.updateBotQueue.mockImplementation(async (_org: string, _id: string, itemId: string, patch: { text?: string; editing?: boolean }) => {
    server.queue = server.queue.map((item) => (item.id === itemId ? { ...item, text: patch.text ?? item.text, editing: patch.editing ?? item.editing, revision: item.revision + 1 } : item));
  });
  client.removeBotQueueItem.mockImplementation(async (_org: string, _id: string, itemId: string) => {
    server.queue = server.queue.filter((item) => item.id !== itemId);
  });
  client.retryBotWake.mockImplementation(async (_org: string, _id: string, revision: number, messageId: string, choice?: ModelChoice) => {
    const last = server.messages.at(-1)!;
    if (revision !== server.bot.revision || messageId !== last.id) throw refused(409, "bot_revision_conflict");
    const next = choice ?? last.choice ?? choiceOf(server.bot);
    check(next);
    Object.assign(server.bot, next, { revision: revision + 1, activity: "waking" });
    server.messages[server.messages.length - 1] = { ...last, status: "waking", failureReason: undefined, choice: next };
    server.page = {};
  });
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of [...Object.values(client), toast, toast.error]) fn.mockClear();
  leaveBotsScope(scope);
  clearCloudProviderConnections();
  connections.read.mockReset().mockResolvedValue(connected("claude", "cursor"));
  discardPendingSend(key);
  setBotDraft(key, "");
  setBotPick(key, null);
  start();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); });
const show = async (id = BOT, props: Record<string, unknown> = {}) => {
  const { organizationId: _o, ownerUserId: _u, projectId: _p, instructions: _i, agent: _a, model: _m, effort: _e, fast: _f, createdAt: _c, ...summary } = server.bot;
  act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
    key: id, scope, summary: { ...summary, id }, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(), ...props,
  }))));
  await settle();
};
/** Another window changed something: this one reads it. */
const read = async () => { act(() => refreshBot(scope, BOT)); await settle(); };
/** What is written there, without the icon's own name. */
const words = (target: Element | null) => {
  const copy = target?.cloneNode(true) as Element | undefined;
  for (const icon of copy?.querySelectorAll("svg") ?? []) icon.remove();
  return copy?.textContent ?? null;
};
const field = () => words(host.querySelector("[data-bot-model-pill]"));
const trigger = () => host.querySelector<HTMLButtonElement>("[data-bot-model-trigger]");
const input = () => host.querySelector<HTMLTextAreaElement>("[data-bot-input]")!;
const sendButton = () => host.querySelector<HTMLButtonElement>("[data-bot-send]")!;
const card = () => host.querySelector<HTMLElement>("[data-bot-pending]");
const title = () => card()?.querySelector("[data-bot-pending-title]")?.textContent;
/** The red triangle before the card's title. */
const isRed = () => !!card()?.querySelector(".text-red-text");
const cardAction = () => card()!.querySelector<HTMLButtonElement>("[data-bot-pending-action]");
const row = (id: string) => host.querySelector<HTMLElement>(`[data-bot-queue-row='${id}']`)!;
const mark = (id: string) => words(row(id).querySelector("[data-bot-queue-model]"));
const click = async (target: Element | null | undefined) => { act(() => { (target as HTMLElement).click(); }); await settle(); };
const press = (target: Element, name: string) =>
  act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const openRow = async (name: string) => {
  if (!document.querySelector("[data-bot-model-menu]")) await press(trigger()!, "Enter");
  await settle();
  await press(document.querySelector(`[data-bot-model-row='${name}']`)!, "ArrowRight");
  await settle();
};
const pick = async (choice: ModelChoice) => {
  await openRow("model");
  await click(document.querySelector(`[data-bot-model='${choice.model}']`));
};
const type = (text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), text);
  input().dispatchEvent(new Event("input", { bubbles: true }));
});
const say = async (text: string) => { type(text); await press(input(), "Enter"); await settle(); };
const sends = () => client.sendBotMessage.mock.calls.map(([, , text, sendKey, choice]: unknown[]) => ({ text, key: sendKey, choice }));
const lastChoice = () => sends().at(-1)!.choice;

describe("the model in the writing field", () => {
  it("is the Bot's own, unless a message waits, unless the person picked one", async () => {
    await show();
    expect(field()).toBe("Opus 5.5 High");
    server.bot.activity = "working";
    server.queue = [waits(1, HAIKU)];
    await read();
    expect(field()).toBe("Haiku 5.5 High");
    await pick(SONNET);
    expect(field()).toBe("Sonnet 5.5 High");
    expect(client.sendBotMessage).not.toHaveBeenCalled();
  });

  it("follows the last waiting message, and passes over one that is held", async () => {
    server.bot.activity = "working";
    server.queue = [waits(1, OPUS), waits(2, HAIKU)];
    await show();
    expect(field()).toBe("Haiku 5.5 High");
    server.queue = [waits(1, SONNET), waits(2, HAIKU, { blockedReason: "model_unavailable" })];
    await read();
    expect(field()).toBe("Sonnet 5.5 High");
    server.queue = [waits(2, HAIKU, { blockedReason: "model_unavailable" })];
    await read();
    expect(field()).toBe("Opus 5.5 High");
  });

  it("goes back a message when an older service didn't say the last one's model", async () => {
    server.bot.activity = "working";
    server.queue = [waits(1, HAIKU), waits(2, null)];
    await show();
    expect(field()).toBe("Haiku 5.5 High");
  });

  it("is what New Bot would take, from the same agent, when its own is gone", async () => {
    server.bot = { ...server.bot, ...OPUS, effort: "max", fast: true };
    server.options = { modelChange: true, agents: [cursor, without("claude-opus-5-5")] };
    await show();
    // The default of its own agent, with an effort and Fast that this one has.
    expect(field()).toBe("Sonnet 5.5 Medium");
    await say("Check the refunds");
    expect(lastChoice()).toEqual({ ...SONNET, effort: "medium" });
    expect(server.messages.at(-1)).toMatchObject({ text: "Check the refunds", choice: { ...SONNET, effort: "medium" } });
  });

  it("keeps a stored choice as it is while it's offered, also one without an effort", async () => {
    server.bot = { ...server.bot, ...OPUS, effort: null };
    await show();
    expect(field()).toBe("Opus 5.5");
    await say("Check the refunds");
    expect(lastChoice()).toEqual({ ...OPUS, effort: null });
  });

  it.each([
    ["picked", async () => { await pick(SONNET); return SONNET; }],
    ["of the last waiting message", async () => { server.bot.activity = "working"; server.queue = [waits(1, HAIKU)]; await read(); return HAIKU; }],
    ["of the Bot", async () => OPUS],
    ["that replaces a gone one", async () => {
      server.bot = { ...server.bot, ...HAIKU };
      server.options = { modelChange: true, agents: [without("claude-haiku-5-5")] };
      clearBotsScope(scope);
      await show(OTHER_BOT);
      await show();
      return OPUS;
    }],
  ])("sends exactly the one it shows: the model %s", async (_name, prepare) => {
    await show();
    const expected = await prepare();
    expect(field()).toBe(`${{ [OPUS.model]: "Opus", [SONNET.model]: "Sonnet", [HAIKU.model]: "Haiku" }[expected.model]} 5.5 High`);
    await say("Check the refunds");
    expect(sends()).toEqual([{ text: "Check the refunds", key: expect.any(String), choice: expected }]);
  });
});

describe("the menu", () => {
  it("opens while the Bot works and messages wait, and changes neither", async () => {
    server.bot.activity = "working";
    server.messages = [own(1, OPUS, { status: "working" })];
    server.queue = [waits(2, OPUS)];
    await show();
    expect(trigger()!.disabled).toBe(false);
    type("Then compare refunds");
    await pick(HAIKU);
    expect(field()).toBe("Haiku 5.5 High");
    expect(input().value).toBe("Then compare refunds");
    expect(server.queue).toEqual([waits(2, OPUS)]);
    expect(server.bot).toMatchObject(OPUS);
    for (const write of [client.sendBotMessage, client.sendBotQueueItem, client.updateBotQueue, client.performBotAction]) expect(write).not.toHaveBeenCalled();
  });

  const agents = () => [...document.querySelectorAll("[data-bot-agent]")].map((entry) => entry.getAttribute("data-bot-agent"));
  it("offers only the Bot's own agent until the service can change it", async () => {
    await show();
    await openRow("agent");
    expect(agents()).toEqual(["claude"]);
  });

  it("offers the other agent as soon as the service can change it, and sends with it", async () => {
    server.options = { ...server.options, agentChange: true };
    await show();
    await openRow("agent");
    expect(agents()).toEqual(["claude", "cursor"]);
    await click(document.querySelector("[data-bot-agent='cursor']"));
    expect(field()).toBe("Auto");
    await say("How would you repair it?");
    expect(lastChoice()).toEqual(AUTO);
    expect(field()).toBe("Auto");
  });

  it.each([
    ["an older service", () => { server.options = { agents: [claude, cursor] }; }],
    ["a paused Bot of an older service", () => { server.options = { agents: [claude, cursor] }; server.bot.lifecycle = "paused"; }],
  ])("isn't there with %s: a name, and no model in a send", async (_name, prepare) => {
    prepare();
    setBotPick(key, HAIKU);
    await show();
    expect(field()).toBe("Opus 5.5 High");
    expect(trigger()).toBeNull();
    if (server.bot.lifecycle === "active") {
      await say("Check the refunds");
      expect(client.sendBotMessage.mock.lastCall).toHaveLength(4);
    }
  });

  it("isn't there where nothing can be written", async () => {
    server.bot.lifecycle = "archived";
    await show();
    expect(trigger()).toBeNull();
    server.bot.lifecycle = "active";
    server.page = { proRequired: true };
    await read();
    expect(trigger()).toBeNull();
    client.getBotMessages.mockRejectedValue(refused(403, "github_cloud_access_denied"));
    await read();
    expect(host.querySelector("[data-bot-closed]")).not.toBeNull();
    expect(trigger()).toBeNull();
  });

  it("names the model of the waiting message that is being edited, which no pick changes", async () => {
    server.bot.activity = "working";
    server.queue = [waits(1, HAIKU), waits(2, SONNET)];
    await show();
    await click(row(uid(1)).querySelector("[data-bot-queue-edit]"));
    expect(field()).toBe("Haiku 5.5 High");
    expect(trigger()).toBeNull();
    type("Waiting 1, but shorter");
    await press(input(), "Enter");
    await settle();
    expect(server.queue.map(({ text, choice }) => [text, choice])).toEqual([["Waiting 1, but shorter", HAIKU], ["Waiting 2", SONNET]]);
    expect(field()).toBe("Sonnet 5.5 High");
  });
});

describe("before the models are read", () => {
  beforeEach(() => { client.getBotOptions.mockReturnValue(new Promise(() => {})); });

  it("names a waiting message's model without a menu, and sends with it", async () => {
    server.bot.activity = "working";
    server.queue = [waits(1, HAIKU)];
    await show();
    expect(trigger()).toBeNull();
    expect(field()).toBe("Haiku 5.5 High");
    await say("Check the refunds");
    expect(lastChoice()).toEqual(HAIKU);
  });

  it("names no model in a send while nothing shows that the service takes one", async () => {
    server.messages = [own(1), reply(1)];
    await show();
    await say("Check the refunds");
    expect(client.sendBotMessage.mock.lastCall).toHaveLength(4);
  });

  it("sends the model it shows once the conversation carries models", async () => {
    server.messages = [own(1, OPUS), reply(1)];
    await show();
    // Another window's message changed the Bot since; this one still shows the earlier model.
    Object.assign(server.bot, HAIKU);
    expect(field()).toBe("Opus 5.5 High");
    await say("Check the refunds");
    expect(lastChoice()).toEqual(OPUS);
  });
});

describe("a pick", () => {
  it("is used up once the message is sent; the field then follows the Bot", async () => {
    await show();
    await pick(HAIKU);
    await say("Check the refunds");
    expect(botPick(key)).toBeNull();
    expect(field()).toBe("Haiku 5.5 High");
    // As a second window sees it, and after another one changed it.
    Object.assign(server.bot, SONNET);
    await read();
    expect(field()).toBe("Sonnet 5.5 High");
  });

  it("is used up once the message waits; the field then follows that message", async () => {
    server.bot.activity = "working";
    await show();
    await pick(HAIKU);
    await say("Check the refunds");
    expect(botPick(key)).toBeNull();
    expect(field()).toBe("Haiku 5.5 High");
    expect(mark(server.queue[0]!.id)).toBe("Haiku 5.5");
    expect(server.bot).toMatchObject(OPUS);
    server.queue = [];
    await read();
    expect(field()).toBe("Opus 5.5 High");
  });

  it.each([["sent", "idle"], ["waiting", "working"]] as const)("leaves the field on the right model while a %s message is read again", async (_name, activity) => {
    server.bot.activity = activity;
    await show();
    await pick(HAIKU);
    let go!: () => void;
    server.hold = new Promise((resolve) => { go = resolve; });
    await say("Check the refunds");
    expect(botPick(key)).toBeNull();
    expect(field()).toBe("Haiku 5.5 High");
    // A quick second message goes the same way.
    await say("Then compare them");
    expect(sends().map((sent) => sent.choice)).toEqual([HAIKU, HAIKU]);
    server.hold = null;
    await act(async () => go());
    await settle();
    expect(field()).toBe("Haiku 5.5 High");
  });

  it("stays when a waiting message is deleted or edited; without one the field follows what is left", async () => {
    server.bot.activity = "working";
    server.queue = [waits(1, SONNET), waits(2, HAIKU), waits(3, OPUS)];
    await show();
    await pick(HAIKU);
    await click(row(uid(3)).querySelector("[data-bot-queue-delete]"));
    await click(row(uid(1)).querySelector("[data-bot-queue-edit]"));
    type("Changed");
    await press(input(), "Enter");
    await settle();
    expect(server.queue.map((item) => item.text)).toEqual(["Changed", "Waiting 2"]);
    expect(botPick(key)).toEqual(HAIKU);
    expect(field()).toBe("Haiku 5.5 High");
    act(() => setBotPick(key, null));
    await click(row(uid(2)).querySelector("[data-bot-queue-delete]"));
    expect(field()).toBe("Sonnet 5.5 High");
  });

  it("made while a message is on its way is for the next one", async () => {
    await show();
    await pick(HAIKU);
    const answer = client.sendBotMessage.getMockImplementation()!;
    let arrive!: () => void;
    client.sendBotMessage.mockImplementationOnce(async (...args: unknown[]) => { await new Promise<void>((resolve) => { arrive = resolve; }); return answer(...args); });
    await say("Check the refunds");
    await pick(SONNET);
    await act(async () => arrive());
    await settle();
    expect(lastChoice()).toEqual(HAIKU);
    expect(field()).toBe("Sonnet 5.5 High");
  });

  it("waits with its Bot while another one is open, and goes when access ends", async () => {
    await show();
    await pick(HAIKU);
    await show(OTHER_BOT);
    expect(field()).toBe("Opus 5.5 High");
    await show();
    expect(field()).toBe("Haiku 5.5 High");
    act(() => leaveBotsScope(scope));
    expect(botPick(key)).toBeNull();
  });
});

describe("a refused message", () => {
  it.each([
    ["409 while the Bot wakes", () => refused(409, "bot_waking")],
    ["409 while an earlier request stops", () => refused(409, "bot_busy")],
    ["422", () => refused(422, "bot_model_unavailable")],
  ])("is kept with its pick after %s, and Retry sends it with a new key", async (_name, error) => {
    await show();
    await pick(HAIKU);
    server.refuse = error();
    await say("Check the refunds");
    expect(card()!.textContent).toContain("Check the refunds");
    expect(botPick(key)).toEqual(HAIKU);
    expect(field()).toBe("Haiku 5.5 High");
    await click(cardAction());
    const [first, second] = sends();
    expect(second).toMatchObject({ text: "Check the refunds", choice: HAIKU });
    expect(second!.key).not.toBe(first!.key);
    expect(server.messages.map((message) => message.text)).toEqual(["Check the refunds"]);
    expect(botPick(key)).toBeNull();
    expect(card()).toBeNull();
  });

  it("whose model went away goes out with the one the field shows next", async () => {
    await show();
    await pick(HAIKU);
    server.options = { modelChange: true, agents: [without("claude-haiku-5-5")] };
    await say("Check the refunds");
    expect(title()).toBe("Not sent");
    expect(field()).toBe("Opus 5.5 High");
    await click(cardAction());
    expect(sends().map((sent) => sent.choice)).toEqual([HAIKU, OPUS]);
    expect(botPick(key)).toBeNull();
    expect(server.messages).toMatchObject([{ text: "Check the refunds", choice: OPUS }]);
  });

  it("is never replaced by the next one: Send waits, and the draft stays", async () => {
    await show();
    server.refuse = refused(422, "bot_model_unavailable");
    await say("Check the refunds");
    await say("Then compare them");
    expect(sends()).toHaveLength(1);
    expect(card()!.textContent).toContain("Check the refunds");
    expect(input().value).toBe("Then compare them");
    expect(sendButton().disabled).toBe(true);
    expect(sendButton().getAttribute("aria-description")).toBe("Check the pending message first");
    await click(cardAction());
    expect(server.messages.map((message) => message.text)).toEqual(["Check the refunds"]);
    expect(input().value).toBe("Then compare them");
  });
});

describe("a message on its way", () => {
  it("is never replaced by a quick second one: refused, it's still there", async () => {
    await show();
    let refuse!: (error: Error) => void;
    client.sendBotMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
    await say("Check the refunds");
    await say("Then compare them");
    expect(sends()).toHaveLength(1);
    expect(input().value).toBe("Then compare them");
    await act(async () => refuse(refused(409, "bot_busy")));
    await settle();
    expect(card()!.textContent).toContain("Check the refunds");
    await click(cardAction());
    await press(input(), "Enter");
    await settle();
    expect(sends().map((sent) => sent.text)).toEqual(["Check the refunds", "Check the refunds", "Then compare them"]);
  });
});

describe("without Pro", () => {
  const page = () => ({
    menu: !!trigger(), line: host.querySelector("[data-bot-retry]")?.textContent ?? null, send: !!host.querySelector("[data-bot-send]"),
    action: !!card()?.querySelector("[data-bot-pending-action]"), upgrade: !!host.querySelector("[data-bot-upgrade]"),
    switched: [...host.querySelectorAll("[data-bot-switched]")].map((entry) => entry.textContent),
  });

  it("the conversation stays whole, and nothing offers a model, a connection or a send", async () => {
    server.messages = [own(1, OPUS), reply(1), own(2, HAIKU), reply(2)];
    Object.assign(server.bot, HAIKU);
    server.queue = [waits(3, OPUS, { blockedReason: "model_unavailable" }), waits(4, SONNET)];
    server.options = { modelChange: true, agents: [cursor] };
    connections.read.mockResolvedValue(connected("cursor"));
    await show();
    act(() => setBotPick(key, SONNET));
    type("Check the refunds");
    const withPro = { menu: false, line: "Claude is disconnectedReconnect", send: true, action: true, upgrade: false, switched: ["Switched to Haiku 5.5"] };
    expect(page()).toEqual(withPro);

    server.page = { proRequired: true };
    await read();
    expect(page()).toEqual({ menu: false, line: null, send: false, action: false, upgrade: true, switched: ["Switched to Haiku 5.5"] });
    for (const said of ["Request 1", "Answer 1", "Request 2", "Answer 2", "Waiting 3", "Waiting 4"]) expect(host.textContent).toContain(said);
    expect(title()).toBe("2 queued messages");
    expect(isRed()).toBe(false);

    // Nothing asks for models or connections while there is nothing to choose.
    client.getBotOptions.mockClear();
    connections.read.mockClear();
    act(() => root.render(null));
    clearCloudProviderConnections();
    await show();
    expect(page()).toMatchObject({ menu: false, line: null, send: false, upgrade: true });
    expect(client.getBotOptions).not.toHaveBeenCalled();
    expect(connections.read).not.toHaveBeenCalled();

    server.page = {};
    await read();
    expect(page()).toEqual(withPro);
    expect(input().value).toBe("Check the refunds");
    expect(botPick(key)).toEqual(SONNET);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(client.sendBotQueueItem).not.toHaveBeenCalled();
  });

  it("a repository that can't be checked is all that is said, also about a disconnected agent", async () => {
    server.options = { modelChange: true, agents: [cursor] };
    connections.read.mockResolvedValue(connected("cursor"));
    server.messages = [own(1, OPUS), reply(1), own(2, HAIKU), reply(2)];
    await show();
    server.page = { proRequired: true };
    await read();
    client.getBotMessages.mockRejectedValue(refused(503, "bot_source_unverified"));
    await read();
    expect(page()).toMatchObject({ menu: false, line: "Couldn’t verify repository accessRetry", action: false, upgrade: false, switched: [] });
    expect(sendButton().disabled).toBe(true);
    expect(host.textContent).not.toContain("disconnected");
    await say("Check the refunds");
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    // Coming back to it asks for the conversation only.
    connections.read.mockClear();
    act(() => root.render(null));
    clearCloudProviderConnections();
    await show();
    expect(host.querySelector("[data-bot-closed]")).not.toBeNull();
    expect(connections.read).not.toHaveBeenCalled();
  });
});

describe("a message on its way when the conversation can't be verified", () => {
  it("lands among the waiting ones, which show again with the conversation", async () => {
    server.bot.activity = "working";
    await show();
    await pick(SONNET);
    let take!: () => void;
    const send = client.sendBotMessage.getMockImplementation()!;
    client.sendBotMessage.mockImplementationOnce(async (...args: unknown[]) => { await new Promise<void>((resolve) => { take = resolve; }); return send(...args); });
    await say("Check the refunds");
    const conversation = client.getBotMessages.getMockImplementation()!;
    client.getBotMessages.mockRejectedValue(refused(503, "bot_source_unverified"));
    await read();
    expect(host.querySelector("[data-bot-closed]")).not.toBeNull();
    await act(async () => take());
    await settle();
    expect(botPick(key)).toBeNull();
    client.getBotMessages.mockImplementation(conversation);
    await read();
    expect(host.querySelector("[data-bot-closed]")).toBeNull();
    expect(card()!.textContent).toContain("Check the refunds");
    expect(sends()).toMatchObject([{ choice: SONNET }]);
  });
});

describe("a message whose answer was lost", () => {
  it("is asked for again with its own key and model, whatever the field shows by then", async () => {
    await show();
    await pick(HAIKU);
    server.loseAnswer = true;
    await say("Check the refunds");
    expect(title()).toBe("Delivery unconfirmed");
    expect(botPick(key)).toEqual(HAIKU);
    await pick(SONNET);
    await click(cardAction());
    const [first, second] = sends();
    expect(second).toEqual(first);
    expect(server.messages).toHaveLength(1);
    // The later pick was never sent.
    expect(field()).toBe("Sonnet 5.5 High");
    expect(pendingSend(key)?.state ?? "gone").not.toBe("blocked");
  });

  it("names its model while it's another than the Bot's", async () => {
    await show();
    await pick(HAIKU);
    client.sendBotMessage.mockRejectedValueOnce(new TypeError("fetch failed"));
    await say("Check the refunds");
    expect(mark("held")).toBe("Haiku 5.5");
  });

  it("goes again without a model when it first went without one", async () => {
    server.options = { agents: [claude] };
    await show();
    server.loseAnswer = true;
    await say("Check the refunds");
    // The service was updated meanwhile.
    server.options = { modelChange: true, agents: [claude] };
    clearBotsScope(scope);
    await show(OTHER_BOT);
    await show();
    expect(trigger()).not.toBeNull();
    await click(cardAction());
    const [first, second] = client.sendBotMessage.mock.calls;
    expect(second).toEqual(first);
    expect(server.messages).toHaveLength(1);
  });
});

describe("a waiting message", () => {
  it("names its model only when the Bot works with another one", async () => {
    server.bot.activity = "working";
    server.queue = [waits(1, OPUS), waits(2, HAIKU), waits(3, null), waits(4, { ...OPUS, effort: "low" }), waits(5, AUTO)];
    await show();
    expect([1, 2, 3, 4, 5].map((n) => mark(uid(n)))).toEqual([null, "Haiku 5.5", null, null, "Auto"]);
  });

  it("goes out with its own model, not the field's", async () => {
    server.queue = [waits(1, HAIKU)];
    await show();
    await pick(SONNET);
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.calls).toEqual([[ORG, BOT, uid(1), 1]]);
    expect(server.messages).toMatchObject([{ id: uid(1), choice: HAIKU }]);
    expect(botPick(key)).toEqual(SONNET);
  });

  it("whose model is gone says so, and Send takes the one in the field", async () => {
    server.options = { modelChange: true, agents: [without("claude-opus-5-5")] };
    server.queue = [waits(1, OPUS, { blockedReason: "model_unavailable" }), waits(2, HAIKU)];
    await show();
    expect(title()).toBe("Opus 5.5 isn’t available any more");
    expect(isRed()).toBe(true);
    expect(cardAction()!.textContent).toBe("Send");
    expect(mark(uid(1))).toBeNull();
    expect(row(uid(1)).querySelector("[data-bot-queue-edit]")).not.toBeNull();
    await pick(SONNET);
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.calls).toEqual([[ORG, BOT, uid(1), 1, SONNET]]);
    expect(server.messages).toMatchObject([{ id: uid(1), choice: SONNET }]);
    expect(server.queue).toEqual([waits(2, HAIKU)]);
    expect(botPick(key)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("turns into a held one when its model is gone as it is sent; nothing is lost and it's said once", async () => {
    server.queue = [waits(1, HAIKU)];
    await show();
    server.options = { modelChange: true, agents: [without("claude-haiku-5-5")] };
    await click(cardAction());
    expect(title()).toBe("Haiku 5.5 isn’t available any more");
    expect(card()!.textContent).toContain("Waiting 1");
    expect(field()).toBe("Opus 5.5 High");
    expect(toast.error).not.toHaveBeenCalled();
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.lastCall).toEqual([ORG, BOT, uid(1), 1, OPUS]);
    expect(server.queue).toEqual([]);
  });

  it("that is held waits until the models are read, so that the person sees which one it takes", async () => {
    let answer!: (options: BotOptions) => void;
    client.getBotOptions.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    server.queue = [waits(1, OPUS, { blockedReason: "model_unavailable" })];
    await show();
    expect(title()).toBe("Opus 5.5 isn’t available any more");
    expect(cardAction()!.getAttribute("aria-description")).toBe("Loading models");
    await click(cardAction());
    expect(client.sendBotQueueItem).not.toHaveBeenCalled();
    server.options = { modelChange: true, agents: [without("claude-opus-5-5")] };
    await act(async () => answer(server.options));
    await settle();
    expect(field()).toBe("Sonnet 5.5 High");
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.lastCall).toEqual([ORG, BOT, uid(1), 1, SONNET]);
  });

  it.each([["another model", SONNET], ["the same one", HAIKU]])("whose model is offered again goes out with it; a pick of %s stays", async (_name, picked) => {
    server.queue = [waits(1, HAIKU, { blockedReason: "model_unavailable" })];
    await show();
    expect(title()).toBe("1 queued message");
    expect(isRed()).toBe(false);
    expect(mark(uid(1))).toBe("Haiku 5.5");
    expect(field()).toBe("Opus 5.5 High");
    act(() => setBotPick(key, picked));
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.calls).toEqual([[ORG, BOT, uid(1), 1, HAIKU]]);
    expect(server.messages).toMatchObject([{ id: uid(1), choice: HAIKU }]);
    expect(botPick(key)).toEqual(picked);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("whose model isn't known goes out with the one in the field", async () => {
    server.queue = [waits(1, null, { blockedReason: "model_unavailable" })];
    await show();
    await pick(SONNET);
    expect(title()).toBe("1 queued message");
    expect(mark(uid(1))).toBeNull();
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.calls).toEqual([[ORG, BOT, uid(1), 1, SONNET]]);
    expect(botPick(key)).toBeNull();
  });

  it("whose model went away again as it is sent says so once, and stays", async () => {
    server.queue = [waits(1, HAIKU, { blockedReason: "model_unavailable" })];
    await show();
    server.options = { modelChange: true, agents: [without("claude-haiku-5-5")] };
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.lastCall).toEqual([ORG, BOT, uid(1), 1, HAIKU]);
    expect(title()).toBe("Haiku 5.5 isn’t available any more");
    expect(mark(uid(1))).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.lastCall).toEqual([ORG, BOT, uid(1), 1, OPUS]);
    expect(server.queue).toEqual([]);
  });

  it("of another agent keeps it where the service can change the agent, and never changes it without a word", async () => {
    server.options = { modelChange: true, agentChange: true, agents: [claude, cursor] };
    server.queue = [waits(1, AUTO, { blockedReason: "model_unavailable" })];
    await show();
    expect(title()).toBe("1 queued message");
    expect(mark(uid(1))).toBe("Auto");
    server.options = { modelChange: true, agents: [claude, cursor] };
    act(() => root.render(null));
    leaveBotsScope(scope);
    await show();
    expect(title()).toBe("Auto isn’t available any more");
    server.options = { modelChange: true, agentChange: true, agents: [claude, cursor] };
    act(() => root.render(null));
    leaveBotsScope(scope);
    await show();
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.calls).toEqual([[ORG, BOT, uid(1), 1, AUTO]]);
  });

  it("of another agent that is gone says so: nothing else on the page does", async () => {
    server.options = { modelChange: true, agentChange: true, agents: [claude] };
    server.queue = [waits(1, AUTO, { blockedReason: "model_unavailable" })];
    await show();
    expect(title()).toBe("Auto isn’t available any more");
    expect(isRed()).toBe(true);
    expect(host.querySelector("[data-bot-retry]")).toBeNull();
  });

  it.each([
    ["the model is still offered, only not with its effort", () => {
      const [opus, sonnet, haiku] = claude.models;
      server.options = { modelChange: true, agents: [{ ...claude, models: [opus!, sonnet!, { ...haiku!, effortLevels: ["low"] }] }] };
    }],
    ["the models can't be read again", () => {
      server.options = { modelChange: true, agents: [without("claude-haiku-5-5")] };
      client.getBotOptions.mockRejectedValue(refused(500, "internal"));
    }],
  ] as const)("is never refused in silence: %s", async (_name, change) => {
    server.queue = [waits(1, HAIKU)];
    await show();
    change();
    await click(cardAction());
    expect(title()).toBe("1 queued message");
    expect(card()!.textContent).toContain("Waiting 1");
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("keeps its model with an effort it has when its own effort is gone", async () => {
    const [opus, sonnet, haiku] = claude.models;
    server.options = { modelChange: true, agents: [{ ...claude, models: [opus!, sonnet!, { ...haiku!, effortLevels: ["low"], defaultEffort: "low" }] }] };
    server.queue = [waits(1, HAIKU, { blockedReason: "model_unavailable" })];
    await show();
    expect(title()).toBe("1 queued message");
    expect(mark(uid(1))).toBe("Haiku 5.5");
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.calls).toEqual([[ORG, BOT, uid(1), 1, { ...HAIKU, effort: "low" }]]);
  });

  it("held for a reason this version doesn't know stays readable, and takes no other model", async () => {
    server.queue = [waits(1, HAIKU, { blockedReason: "something_new" })];
    await show();
    expect(title()).toBe("1 queued message");
    expect(field()).toBe("Opus 5.5 High");
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.calls).toEqual([[ORG, BOT, uid(1), 1]]);
  });
});

describe("an agent without a model left", () => {
  const reason = "No models are available to this organization";
  it("sends nothing and says so; the draft and the waiting message stay", async () => {
    server.options = { modelChange: true, agents: [cursor] };
    server.queue = [waits(1, OPUS, { blockedReason: "model_unavailable" })];
    await show();
    expect(field()).toBe("Opus 5.5 High");
    expect(trigger()).toBeNull();
    await say("Check the refunds");
    expect(input().value).toBe("Check the refunds");
    expect(sendButton().disabled).toBe(true);
    expect(sendButton().getAttribute("aria-description")).toBe(reason);
    expect(host.querySelector("[data-bot-retry]")!.textContent).toContain(reason);
    expect(cardAction()!.getAttribute("aria-description")).toBe(reason);
    expect(title()).toBe("1 queued message");
    expect(isRed()).toBe(false);
    await click(cardAction());
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(client.sendBotQueueItem).not.toHaveBeenCalled();

    // Models are back: Retry reads them, and everything is still there.
    server.options = { modelChange: true, agents: [claude, cursor] };
    await click(host.querySelector("[data-bot-retry] button"));
    expect(host.querySelector("[data-bot-retry]")).toBeNull();
    expect(sendButton().disabled).toBe(false);
    expect(input().value).toBe("Check the refunds");
  });

  it("offers no Retry that would do nothing, but still asks what became of a lost answer", async () => {
    await show();
    server.loseAnswer = true;
    await say("Check the refunds");
    server.options = { modelChange: true, agents: [cursor] };
    clearBotsScope(scope);
    await show(OTHER_BOT);
    await show();
    expect(host.querySelector("[data-bot-retry]")!.textContent).toContain(reason);
    await click(cardAction());
    expect(sends()).toHaveLength(2);
    expect(sends()[1]).toEqual(sends()[0]);
    expect(card()).toBeNull();

    // Refused, and nothing it could go out with.
    server.options = { modelChange: true, agents: [claude] };
    server.bot.activity = "idle";
    server.messages = [own(1, OPUS, { status: "failed" })];
    clearBotsScope(scope);
    await show(OTHER_BOT);
    await show();
    expect(host.querySelector("[data-bot-turn-failure] button")).not.toBeNull();
    server.options = { modelChange: true, agents: [cursor] };
    await say("Then compare them");
    expect(title()).toBe("Not sent");
    expect(cardAction()!.getAttribute("aria-description")).toBe(reason);
    await click(cardAction());
    expect(sends()).toHaveLength(3);
    act(() => discardPendingSend(key));
    expect(host.querySelector("[data-bot-turn-failure] button")).toBeNull();
  });

  it("can go on with the other agent where the service can change it, but never by itself", async () => {
    server.options = { modelChange: true, agentChange: true, agents: [cursor] };
    await show();
    await say("Check the refunds");
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    await openRow("agent");
    await click(document.querySelector("[data-bot-agent='cursor']"));
    expect(field()).toBe("Auto");
    await press(input(), "Enter");
    await settle();
    expect(lastChoice()).toEqual(AUTO);
  });
});

describe("a disconnected agent", () => {
  const noModels = "No models are available to this organization";
  const line = () => host.querySelector<HTMLElement>("[data-bot-retry]");
  const reconnect = () => line()?.querySelector<HTMLElement>("[data-bot-reconnect]") ?? null;
  const reasonOf = (button: Element | null) => button!.getAttribute("aria-description");
  const waits1 = () => { server.queue = [waits(1, choiceOf(server.bot), { blockedReason: "model_unavailable" })]; };
  /** The service offers a disconnected agent's models to nobody. */
  const offers = (...agents: ("claude" | "cursor")[]) => {
    server.options = { ...server.options, agents: [claude, cursor].filter((entry) => agents.includes(entry.id)) };
    connections.read.mockResolvedValue(connected(...agents));
  };
  /** Settings connected or disconnected one, and publishes its own read. */
  const inSettings = async (...agents: ("claude" | "cursor")[]) => {
    offers(...agents);
    await new Promise((resolve) => setTimeout(resolve, 2));
    act(() => { cloudOrganizationConnectionsCache.setData(settingsOwnerKey("user", ORG), connected(...agents) as never); });
    await settle();
  };

  it.each([["Claude", OPUS, "cursor"], ["Cursor", AUTO, "claude"]] as const)("%s: says so and leads to it in Settings; nothing is sent and everything stays", async (label, choice, other) => {
    Object.assign(server.bot, choice);
    waits1();
    offers(other);
    const asked: string[] = [];
    const stop = [subscribeUserSettingsSection((section) => asked.push(section)), subscribeProviderSettingsTab((agent) => asked.push(agent))];
    await show(BOT, { onReconnect: () => asked.push("the page") });
    await say("Check the refunds");

    const reason = `${label} is disconnected`;
    expect(line()!.textContent).toBe(`${reason}Reconnect`);
    expect(reasonOf(sendButton())).toBe(reason);
    expect(sendButton().disabled).toBe(true);
    expect(reasonOf(cardAction())).toBe(reason);
    // One reason on the page: the card is an ordinary one.
    expect(title()).toBe("1 queued message");
    expect(isRed()).toBe(false);
    expect(host.textContent!.split("disconnected")).toHaveLength(2);
    expect(host.textContent).not.toContain("available");
    await click(cardAction());
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(client.sendBotQueueItem).not.toHaveBeenCalled();
    expect(input().value).toBe("Check the refunds");
    expect(row(uid(1)).textContent).toContain("Waiting 1");

    // Settings knows where to open before the page changes.
    await click(reconnect());
    expect(asked).toEqual([choice.agent, "providers", "the page"]);
    for (const end of stop) end();
  });

  it("works again once it's reconnected, without Retry", async () => {
    waits1();
    offers("cursor");
    await show();
    type("Check the refunds");
    expect(reconnect()).not.toBeNull();

    await inSettings("claude", "cursor");
    expect(line()).toBeNull();
    expect(sendButton().disabled).toBe(false);
    expect(input().value).toBe("Check the refunds");
    expect(title()).toBe("1 queued message");
    expect(isRed()).toBe(false);
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.calls).toEqual([[ORG, BOT, uid(1), 1, OPUS]]);
    await press(input(), "Enter");
    await settle();
    expect(sends()).toMatchObject([{ text: "Check the refunds", choice: OPUS }]);
  });

  it("lets a held message keep its own model after reconnecting; a pick stays for the next one", async () => {
    server.queue = [waits(1, HAIKU, { blockedReason: "model_unavailable" })];
    await show();
    await pick(SONNET);
    await inSettings("cursor");
    expect(reasonOf(cardAction())).toBe("Claude is disconnected");
    expect(mark(uid(1))).toBe("Haiku 5.5");

    await inSettings("claude", "cursor");
    expect(title()).toBe("1 queued message");
    expect(mark(uid(1))).toBe("Haiku 5.5");
    expect(field()).toBe("Sonnet 5.5 High");
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.calls).toEqual([[ORG, BOT, uid(1), 1, HAIKU]]);
    expect(field()).toBe("Sonnet 5.5 High");
    expect(botPick(key)).toEqual(SONNET);
  });

  it("lets a held message go out with the other agent when the person picks it, and then doesn't name its own", async () => {
    server.options = { modelChange: true, agentChange: true, agents: [] };
    server.queue = [waits(1, HAIKU, { blockedReason: "model_unavailable" })];
    offers("cursor");
    await show();
    await openRow("agent");
    await click(document.querySelector("[data-bot-agent='cursor']"));
    expect(title()).toBe("1 queued message");
    expect(mark(uid(1))).toBeNull();
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.calls).toEqual([[ORG, BOT, uid(1), 1, AUTO]]);
    expect(botPick(key)).toBeNull();
  });

  it("works again when the person comes back to the page after reconnecting", async () => {
    offers("cursor");
    await show();
    type("Check the refunds");
    act(() => root.render(null));
    await inSettings("claude", "cursor");
    await show();
    expect(line()).toBeNull();
    expect(input().value).toBe("Check the refunds");
    expect(sendButton().disabled).toBe(false);
  });

  it("says that the models are being read after reconnecting, and offers Retry when that fails", async () => {
    waits1();
    offers("cursor");
    await show();
    type("Check the refunds");
    let fail!: (error: Error) => void;
    client.getBotOptions.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    await inSettings("claude", "cursor");
    expect(line()).toBeNull();
    expect(reasonOf(sendButton())).toBe("Loading models");
    expect(reasonOf(cardAction())).toBe("Loading models");

    client.getBotOptions.mockRejectedValue(refused(500, "internal"));
    vi.useFakeTimers();
    try {
      await act(async () => { fail(refused(500, "internal")); await vi.advanceTimersByTimeAsync(20_000); });
    } finally { vi.useRealTimers(); }
    expect(line()!.textContent).toBe(`${noModels}Retry`);
    expect(reasonOf(sendButton())).toBe(noModels);

    client.getBotOptions.mockImplementation(async () => server.options);
    await click(line()!.querySelector("button"));
    expect(line()).toBeNull();
    expect(sendButton().disabled).toBe(false);
  });

  it("isn't blamed while it's connected: without a model the old words stay, and nothing is read in a loop", async () => {
    server.options = { modelChange: true, agents: [cursor] };
    await show();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await settle();
    expect(line()!.textContent).toBe(`${noModels}Retry`);
    expect(reconnect()).toBeNull();
    expect(connections.read).toHaveBeenCalledTimes(1);
    expect(client.getBotOptions.mock.calls.length).toBeLessThan(3);

    client.getBotOptions.mockClear();
    await click(line()!.querySelector("button"));
    expect(line()!.textContent).toBe(`${noModels}Retry`);
    expect(client.getBotOptions).toHaveBeenCalledTimes(1);
    expect(connections.read).toHaveBeenCalledTimes(1);
  });

  it("isn't blamed before its connection is known, nor when that can't be read; Retry asks for both", async () => {
    let answer!: (value: unknown) => void;
    offers("cursor");
    connections.read.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await show();
    expect(line()!.textContent).toBe(`${noModels}Retry`);
    await act(async () => { answer(connected("cursor")); });
    await settle();
    expect(line()!.textContent).toBe("Claude is disconnectedReconnect");

    act(() => root.render(null));
    leaveBotsScope(scope);
    clearCloudProviderConnections();
    connections.read.mockRejectedValue(refused(500, "internal"));
    vi.useFakeTimers();
    try {
      await show();
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    } finally { vi.useRealTimers(); }
    expect(line()!.textContent).toBe(`${noModels}Retry`);
    expect(reasonOf(sendButton())).toBe(noModels);
    connections.read.mockResolvedValue(connected("cursor"));
    await click(line()!.querySelector("button"));
    expect(line()!.textContent).toBe("Claude is disconnectedReconnect");
  });

  it("is only the Bot's own: another one that comes or goes changes nothing here", async () => {
    await show();
    client.getBotOptions.mockClear();
    await inSettings("claude");
    expect(line()).toBeNull();
    expect(client.getBotOptions).not.toHaveBeenCalled();
    await say("Check the refunds");
    expect(lastChoice()).toEqual(OPUS);
  });

  it("is noticed when Settings disconnects it", async () => {
    await show();
    expect(sendButton().getAttribute("aria-description")).not.toBe("Claude is disconnected");
    await inSettings("cursor");
    type("Check the refunds");
    expect(line()!.textContent).toBe("Claude is disconnectedReconnect");
    expect(reasonOf(sendButton())).toBe("Claude is disconnected");
  });

  it("is noticed when a message is refused; the message goes out after reconnecting", async () => {
    await show();
    offers("cursor");
    await say("Check the refunds");
    expect(title()).toBe("Not sent");
    expect(card()!.textContent).toContain("Check the refunds");
    expect(line()!.textContent).toBe("Claude is disconnectedReconnect");
    expect(reasonOf(cardAction())).toBe("Claude is disconnected");
    await click(cardAction());
    expect(sends()).toHaveLength(1);

    await inSettings("claude", "cursor");
    expect(line()).toBeNull();
    await click(cardAction());
    expect(sends()).toMatchObject([{ choice: OPUS }, { text: "Check the refunds", choice: OPUS }]);
    expect(card()).toBeNull();
  });

  it("is noticed when a waiting message is refused: the line says it, not a notice too", async () => {
    server.queue = [waits(1, OPUS)];
    await show();
    offers("cursor");
    await click(cardAction());
    expect(line()!.textContent).toBe("Claude is disconnectedReconnect");
    expect(title()).toBe("1 queued message");
    expect(isRed()).toBe(false);
    expect(toast.error).not.toHaveBeenCalled();
    await inSettings("claude", "cursor");
    await click(cardAction());
    expect(client.sendBotQueueItem.mock.lastCall).toEqual([ORG, BOT, uid(1), 1, OPUS]);
    expect(server.queue).toEqual([]);
  });

  it("keeps a message that didn't wake the Bot, and says why Retry is off", async () => {
    server.bot.activity = "failed";
    server.messages = [own(1, OPUS, { status: "failed", failureReason: "wake_failed" })];
    server.page = { failureReason: "wake_failed", recovery: "restart" };
    offers("cursor");
    await show();
    expect(reasonOf(cardAction())).toBe("Claude is disconnected");
    await click(cardAction());
    expect(client.retryBotWake).not.toHaveBeenCalled();
    expect(card()!.textContent).toContain("Request 1");
    await inSettings("claude", "cursor");
    await click(cardAction());
    expect(client.retryBotWake.mock.calls).toEqual([[ORG, BOT, 4, uid(1)]]);
  });

  it("leaves the other agent in the menu where the service can change it", async () => {
    server.options = { modelChange: true, agentChange: true, agents: [] };
    offers("cursor");
    await show();
    expect(reconnect()).not.toBeNull();
    await openRow("agent");
    await click(document.querySelector("[data-bot-agent='cursor']"));
    expect(line()).toBeNull();
    await say("Check the refunds");
    expect(lastChoice()).toEqual(AUTO);
  });

  it("is said once when its card says it already, and that card leads to the same place", async () => {
    const provider = vi.fn(), onReconnect = vi.fn();
    const stop = subscribeProviderSettingsTab(provider);
    await show(BOT, { onReconnect });
    server.refuse = Object.assign(refused(409, "agent_login_required"), { agent: "claude" });
    await say("Check the refunds");
    await inSettings("cursor");
    expect(title()).toBe("Claude is disconnected");
    expect(line()).toBeNull();
    await click(cardAction());
    expect(provider.mock.calls).toEqual([["claude"]]);
    expect(onReconnect).toHaveBeenCalledTimes(1);
    stop();
  });

  it("changes nothing with an older service, which takes no model", async () => {
    server.options = { agents: [] };
    offers("cursor");
    await show();
    expect(line()).toBeNull();
    type("Check the refunds");
    expect(sendButton().disabled).toBe(false);
  });
});

describe("a Bot that didn't wake", () => {
  const failed = (choice: ModelChoice) => {
    server.bot = { ...server.bot, ...choice, activity: "failed" };
    server.messages = [own(1, choice, { status: "failed", failureReason: "wake_failed" })];
    server.page = { failureReason: "wake_failed", recovery: "restart" };
  };

  it("is started again with the model picked meanwhile, for the same message", async () => {
    failed(OPUS);
    await show();
    await pick(HAIKU);
    await click(cardAction());
    expect(client.retryBotWake.mock.calls).toEqual([[ORG, BOT, 4, uid(1), HAIKU]]);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(botPick(key)).toBeNull();
    expect(field()).toBe("Haiku 5.5 High");
  });

  it("keeps the message's own model without a pick, also when another one waits with a different model", async () => {
    failed(OPUS);
    server.queue = [waits(2, HAIKU)];
    await show();
    expect(field()).toBe("Haiku 5.5 High");
    await click(cardAction());
    expect(client.retryBotWake.mock.calls).toEqual([[ORG, BOT, 4, uid(1)]]);
    expect(server.messages).toMatchObject([{ choice: OPUS }]);
  });

  it("takes the field's model when the message's own is gone", async () => {
    failed(HAIKU);
    server.options = { modelChange: true, agents: [without("claude-haiku-5-5")] };
    await show();
    expect(field()).toBe("Opus 5.5 High");
    await click(cardAction());
    expect(client.retryBotWake.mock.calls).toEqual([[ORG, BOT, 4, uid(1), OPUS]]);
  });

  it("keeps the pick and the message when Retry is refused", async () => {
    failed(OPUS);
    await show();
    await pick(HAIKU);
    client.retryBotWake.mockRejectedValueOnce(refused(409, "bot_busy"));
    await click(cardAction());
    expect(card()!.textContent).toContain("Request 1");
    expect(field()).toBe("Haiku 5.5 High");
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("names no model on Retry with an older service", async () => {
    failed(OPUS);
    server.options = { agents: [claude] };
    server.messages = [own(1, undefined, { status: "failed", failureReason: "wake_failed" })];
    await show();
    await click(cardAction());
    expect(client.retryBotWake.mock.calls).toEqual([[ORG, BOT, 4, uid(1)]]);
  });
});

describe("Switched to", () => {
  const switches = () => [...host.querySelectorAll("[data-bot-switched]")].map((entry) => entry.textContent);
  it("stands after the first message with another model and before its answer", async () => {
    server.messages = [own(1, OPUS), reply(1), own(2, AUTO), reply(2), own(3, AUTO), reply(3), own(4, HAIKU, { status: "working" })];
    await show();
    expect(switches()).toEqual(["Switched to Auto", "Switched to Haiku 5.5"]);
    const text = host.querySelector("[data-bot-thread]")!.textContent!;
    const order = ["Request 2", "Switched to Auto", "Answer 2"].map((part) => text.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
  });

  it("isn't there where one of the two models is unknown, or only the effort changed", async () => {
    server.messages = [own(1), reply(1), own(2, HAIKU), reply(2), own(3), reply(3), own(4, OPUS), reply(4), own(5, { ...OPUS, effort: "low" }), reply(5)];
    await show();
    expect(switches()).toEqual([]);
  });
});
