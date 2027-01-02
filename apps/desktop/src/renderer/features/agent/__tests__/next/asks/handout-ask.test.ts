// @vitest-environment jsdom
// Work that an agent wants to hand on, from the list of another computer or Cloud down to the press.
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HandoutCard, HandoutGoOn } from "../../../../../../../shared/agent-handout";
import { button, card, click, createChat, focusBox, key, later, placeholder, shows, startClock, type } from "./a-chat";

const s = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn() }));
vi.mock("../../../../../shared/ui/primitives/elements/toast", async original => ({ ...await original<object>(), toast: { info: s.info, error: s.error } }));
vi.mock("../../../../settings/internal-features", async original => ({ ...await original<object>(), useInternalFeatureActive: () => true }));
vi.mock("../../../composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));
vi.mock("../../../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceMentionPaths: vi.fn(async () => []) }));

import { RemoteHostBridge } from "../../../../../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../../../platform/bridge/remote-router";
import { HandoutApproval } from "../../../../remote-hosts/handout-approval";

const ORG = "22222222-2222-4222-8222-222222222222", WS = "11111111-1111-4111-8111-111111111111", CHAT = `cloud:${ORG}:${WS}:chat`, MAC = "33333333-3333-4333-8333-333333333333";
const pressed = vi.fn(async (..._: unknown[]): Promise<{ ok: boolean; result?: string }> => ({ ok: true, result: "taken" }));
const open: ReturnType<typeof createChat>[] = [];
let bridge: RemoteHostBridge;
const work = (askId: string, { text = `Work ${askId}`, to, ...more }: Partial<HandoutCard> & { text?: string; to?: object } = {}): HandoutCard => ({
  askId, hostId: null, computer: "Studio Mac", repository: "ledger-web", until: Date.now() + 60_000, ...more,
  draft: { from: { workspaceId: WS, chatId: "chat", title: "Invoice dates", depth: 0, mode: "ask" }, text,
    to: { kind: "new-chat", at: { at: "computer", computerId: MAC }, projectId: "web", workspace: { kind: "new", name: null, baseBranch: "main" }, provider: "codex", model: "gpt-x", effort: "high", name: null, mode: "ask", ...to } as never } });
const ask = (cards: HandoutCard[], goOn: HandoutGoOn[] = []) => act(async () => { bridge.apply({ kind: "handouts", cards, elsewhere: [], goOn } as never); });
async function chatWith(cards: HandoutCard[], goOn: HandoutGoOn[] = []) {
  const chat = createChat({ asks: chat => createElement(HandoutApproval, { chatId: CHAT, active: true, agentName: "Claude", onSay: text => chat.said.push(text) }) });
  open.push(chat);
  await chat.show();
  await ask(cards, goOn);
  later(1_000);
  return chat;
}
const reads = (chat: { pane: HTMLElement }) => card(chat as never)?.textContent ?? null;

beforeEach(() => {
  startClock();
  pressed.mockReset().mockResolvedValue({ ok: true, result: "taken" });
  bridge = new RemoteHostBridge({ active: () => true, commands: { handout: pressed } as never });
  setRemoteRouter(bridge);
  bridge.apply({ kind: "hosts", enabled: true, hosts: [] });
});
afterEach(async () => { for (const chat of open.splice(0)) await chat.off(); setRemoteRouter(null); vi.restoreAllMocks(); (document.activeElement as HTMLElement | null)?.blur?.(); });

describe("work that is handed on", () => {
  it("says what it is and where it goes, and keeps the rest behind Details", async () => {
    const chat = await chatWith([work("a", { text: "Run the invoice tests", model: "GPT X", goesOn: "cloud" } as never)]);
    expect(reads(chat)).toContain("Hand this to Studio Mac?Run the invoice tests");
    expect(reads(chat)).toContain("new workspace in ledger-webDetails");
    await click(chat, "Details");
    expect([...card(chat)!.querySelectorAll("dl > div")].map(({ children }) => [...children].map(({ textContent }) => textContent))).toEqual([
      ["Effort", "High"], ["Starts from", "main"], ["Sign-in", "The Codex one on Studio Mac"], ["After that", "This chat goes on by itself, and wakes its workspace"]]);
  });

  it("means No with Enter, and has no key for a yes", async () => {
    await chatWith([work("a", { always: "ledger-web" })]);
    await key("Enter", { metaKey: true });
    await key("Enter", { metaKey: true, shiftKey: true });
    expect(pressed).not.toHaveBeenCalled();
    await key("Enter");
    expect(pressed.mock.calls).toEqual([["a", false, false]]);
  });

  it("allows once or for the project, and only by what was pressed", async () => {
    const chat = await chatWith([work("a", { always: "ledger-web" })]);
    await click(chat, "Always allow in ledger-web");
    await ask([work("b")]);
    later(1_000);
    await click(chat, "Approve once");
    expect(pressed.mock.calls).toEqual([["a", true, true], ["b", true, false]]);
  });

  it("takes one answer at a time", async () => {
    pressed.mockReturnValue(new Promise(() => {}));
    const chat = await chatWith([work("a")]);
    await click(chat, "Approve once");
    later(1_000);
    await click(chat, "No");
    await key("Enter");
    expect([pressed.mock.calls.length, [...card(chat)!.querySelectorAll("button:disabled")].length]).toEqual([1, 2]);
  });

  it("never lets the press for the first answer the second", async () => {
    const chat = await chatWith([work("a"), work("b")]);
    await click(chat, "Approve once", 1);
    await ask([work("b")]);
    later(120);
    await click(chat, "Approve once", 2);
    expect(pressed.mock.calls).toEqual([["a", true, false]]);
  });

  it("says the text only once the No counted", async () => {
    pressed.mockResolvedValueOnce({ ok: false });
    const chat = await chatWith([work("said")]);
    await focusBox(chat);
    await type(chat, "Do it here");
    await key("Enter");
    expect([chat.said, shows(chat), reads(chat)]).toEqual([[], ["Do it here"], expect.stringContaining("Not confirmed, try again")]);
    later(1_000);
    await key("Enter");
    expect([pressed.mock.calls, chat.said, shows(chat)]).toEqual([[["said", false, false], ["said", false, false]], ["Do it here"], [""]]);
  });

  it("keeps the text when the answer was taken and then turned down, and asks again under another ID", async () => {
    const chat = await chatWith([work("turned", { text: "The same work" })]);
    pressed.mockImplementationOnce(async () => { bridge.apply({ kind: "handouts", cards: [work("again", { text: "The same work", refused: "time" })], elsewhere: [] } as never); return { ok: true, result: "taken" }; });
    await focusBox(chat);
    await type(chat, "Do it here");
    await key("Enter");
    expect([chat.said, shows(chat), reads(chat)]).toEqual([[], ["Do it here"], expect.stringContaining("Wrong clock on one device")]);
    await key("Enter");
    expect(pressed).toHaveBeenCalledTimes(1);
    later(1_000);
    await key("Enter");
    expect([pressed.mock.calls.at(-1), chat.said]).toEqual([["again", false, false], ["Do it here"]]);
  });

  it("can't be answered where this device may not allow it", async () => {
    const chat = await chatWith([work("a", { refused: "app" })]);
    await click(chat, "Approve once");
    await key("Enter");
    expect([pressed.mock.calls, placeholder(chat), reads(chat)]).toEqual([[], "Answer on another device", expect.stringContaining("Can’t allow it on this device")]);
  });

  it("stays while Zeros has paused connections, and is an open question again after that", async () => {
    const chat = await chatWith([work("a", { text: "Stays" })]);
    pressed.mockImplementationOnce(async () => { bridge.apply({ kind: "handouts", cards: [], elsewhere: [] } as never); return { ok: true, result: "paused" }; });
    await click(chat, "Approve once");
    expect(reads(chat)).toContain("Paused, comes back by itself");
    pressed.mockResolvedValueOnce({ ok: true, result: "over" });
    later(1_000);
    await click(chat, "Approve once");
    expect([reads(chat), s.info.mock.calls]).toEqual([expect.stringContaining("Paused, comes back by itself"), []]);
    await ask([work("b", { text: "Stays" })]);
    expect(reads(chat)).not.toContain("Paused");
    later(1_000);
    await click(chat, "Approve once");
    expect(pressed.mock.calls.at(-1)).toEqual(["b", true, false]);
  });

  it("goes when somebody else answered, and says so", async () => {
    const chat = await chatWith([work("a")]);
    pressed.mockImplementationOnce(async () => { bridge.apply({ kind: "handouts", cards: [], elsewhere: [] } as never); return { ok: true, result: "over" }; });
    await click(chat, "Approve once");
    expect([reads(chat), s.info.mock.calls.length]).toEqual([null, 1]);
  });
});

it("asks whether agents may go on, and stops with Enter", async () => {
  const chat = await chatWith([], [{ askId: "on", workspaceId: WS, chatId: "chat", times: 50 }]);
  expect(reads(chat)).toBe("Keep passing work on?50 times without youContinueStop here↵");
  expect(button(chat, "Continue")).toBeTruthy();
  await key("Enter");
  expect(pressed.mock.calls).toEqual([["on", false, false]]);
});
