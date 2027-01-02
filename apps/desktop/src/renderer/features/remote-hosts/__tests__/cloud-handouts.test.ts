// @vitest-environment jsdom
import { randomUUID } from "node:crypto";
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HandoutCard, HandoutElsewhere } from "../../../../../shared/agent-handout";
import { cloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { RemoteHostBridge, watchRemotePrompts } from "../../../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

const ORG = "22222222-2222-4222-8222-222222222222", WORKSPACE = "11111111-1111-4111-8111-111111111111", TOWER = randomUUID(), CHAT = "chat";
const s = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), notified: vi.fn(), known: true, moved: [] as (() => void)[], refreshed: vi.fn(async () => {}) }));
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: { error: s.error, info: s.info } }));
vi.mock("../../../platform/notify-user", () => ({ notifyHandoutAsked: s.notified }));
vi.mock("../../../state/cloud-workspace-catalog", async original => ({ ...await original<object>(), refreshCloudWorkspaceCatalog: s.refreshed,
  cloudWorkspaceDocumentById: (id: string) => s.known && id === WORKSPACE ? { id, organizationId: ORG } : undefined, subscribeCloudWorkspaces: (moved: () => void) => { s.moved.push(moved); return () => {}; } }));
import { BLANK, useAnyChatAwaitingKind, useChatAwaitingKind, useChatWorkingActivity, useSessionsStore } from "../../agent/sessions-store";
import { useLocalCommandMeta } from "../../agent/renderers/use-local-command-meta";
import { startCloudHandouts } from "../cloud-handouts";
import { HandoutApproval } from "../handout-approval";
import { clickLater } from "../../agent/__tests__/after-the-wait";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const id = (chat = CHAT) => cloudScopedId({ organizationId: ORG, workspaceId: WORKSPACE }, chat);
const pressed = vi.fn(async (..._args: unknown[]): Promise<{ ok: boolean; result?: string }> => ({ ok: true, result: "taken" }));
let bridge: RemoteHostBridge, root: Root, element: HTMLDivElement, stop: () => void;

const card = (change: Partial<HandoutCard> = {}, chatId = CHAT): HandoutCard => ({ askId: randomUUID(), hostId: null, computer: "tower", repository: "website", until: Date.now() + 60_000,
  draft: { from: { workspaceId: WORKSPACE, chatId, title: "Benchmarks", depth: 0, mode: "ask" }, text: "Run the benchmarks and send me the numbers.",
    to: { kind: "new-chat", at: { at: "computer", computerId: TOWER }, projectId: "web", workspace: { kind: "new", name: null, baseBranch: null }, provider: "codex", model: null, effort: null, name: null, mode: "ask" } }, ...change });
const tell = (cards: HandoutCard[], elsewhere: HandoutElsewhere[] = []) => act(async () => { bridge.apply({ kind: "handouts", cards, elsewhere }); });
const call = (args: object, status = "in_progress") => ({ kind: "tool", id: "t", toolKind: "mcp", status, title: "", rawInput: { server: "zeros_workspace", tool: "CallWorkspaceTool", arguments: args } }) as never;
const HANDS = { operation: "session.create", input: { computer: TOWER, repository: "web", provider: "codex", text: "Run the benchmarks" } };
function Marks({ calls }: { calls: never[] }) {
  const awaiting = useChatAwaitingKind(id()), any = useAnyChatAwaitingKind([id("other"), id()]), working = useChatWorkingActivity(id());
  return createElement("output", null, JSON.stringify([awaiting, any, working]), calls.map((each, key) => createElement(Row, { key, each })));
}
function Row({ each }: { each: never }) { const meta = useLocalCommandMeta(each, id()); return createElement("i", null, meta ? `${String(meta.label)}: ${String(meta.trailing)}` : "-"); }
const show = (active = true, calls: never[] = []) => act(async () => root.render(createElement(TooltipProvider, null, createElement(Fragment, null, createElement("div", { "data-card": "" }, createElement(HandoutApproval, { chatId: id(), active })), createElement(Marks, { calls })))));
const shown = () => element.querySelector("[data-card]")!.textContent ?? "";
const marks = () => JSON.parse(element.querySelector("output")!.firstChild!.textContent!) as unknown[];
const button = (text: string) => [...element.querySelectorAll("button")].find(item => item.textContent?.includes(text))!;
const press = (text: string) => act(async () => { clickLater(button(text)); });

beforeEach(async () => {
  s.known = true; s.moved = [];
  useSessionsStore.setState({ sessions: { [id()]: { ...BLANK, agentId: "claude", cwd: `cloud:${ORG}:${WORKSPACE}`, status: "streaming" } as never }, pendingLocalTurns: {}, askingChats: new Set() });
  bridge = new RemoteHostBridge({ active: () => true, commands: { handout: pressed } as never });
  setRemoteRouter(bridge);
  stop = startCloudHandouts();
  bridge.apply({ kind: "hosts", enabled: true, hosts: [] });
  element = document.createElement("div"); document.body.append(element); root = createRoot(element);
  await show();
});
afterEach(async () => { await act(async () => { root.unmount(); stop(); }); element.remove(); setRemoteRouter(null); pressed.mockReset().mockResolvedValue({ ok: true, result: "taken" }); vi.clearAllMocks(); });

describe("work that an agent in Cloud wants to hand to one of the person's computers", () => {
  it("asks in that chat, which then waits, with a Local chat's words and No first, and tells the person once", async () => {
    expect([shown(), marks()]).toEqual(["", [null, null, "running"]]);
    await tell([card({}, "other")]);
    expect([shown(), marks()]).toEqual(["", [null, "approval", "running"]]);
    const mine = card();
    await tell([mine]);
    expect(shown()).toContain("Let this agent hand work to tower?");
    expect([...element.querySelectorAll("[data-permission-context-item]")].map(item => item.textContent)).toEqual(["Codex · Default model", "New workspace in website", "Uses the sign-in on tower"]);
    expect([document.activeElement === button("No"), marks()]).toEqual([true, ["approval", "approval", null]]);
    await tell([mine]);
    expect(s.notified.mock.calls).toEqual([[id("other"), expect.any(String)], [id(), mine.askId]]);
    await press("Approve once");
    expect([pressed.mock.calls, shown()]).toEqual([[[mine.askId, true, false]], ""]);
    await tell([]);
    expect(marks()).toEqual([null, null, "running"]);
  });

  it("waits for the person also where the chat has gone on often without them, and takes their word by the same way", async () => {
    const question = { askId: randomUUID(), workspaceId: WORKSPACE, chatId: CHAT, times: 50 }, heard: unknown[] = [];
    const unwatch = watchRemotePrompts(() => heard.push(bridge.goOn(id())));
    await act(async () => { bridge.apply({ kind: "handouts", cards: [], elsewhere: [], goOn: [question] }); });
    expect([bridge.goOn(id()), bridge.goOn(id("other")), marks()[0]]).toEqual([question, null, "approval"]);
    expect(bridge.goOn(id())).toBe(bridge.goOn(id()));
    expect(s.notified.mock.calls).toEqual([[id(), question.askId]]);
    expect(await bridge.pressHandout(question.askId, true)).toBe("taken");
    expect(pressed.mock.calls).toEqual([[question.askId, true, false]]);
    await tell([]);
    expect([bridge.goOn(id()), marks()[0]]).toEqual([null, null]);
    unwatch();
    expect(heard).toEqual([question, null]);
  });

  it("asks whether agents may go on with this Mac's words, Stop here first, after a question about handing on", async () => {
    const goOn = { askId: randomUUID(), workspaceId: WORKSPACE, chatId: CHAT, times: 50 }, mine = card();
    const both = (cards: HandoutCard[]) => act(async () => { bridge.apply({ kind: "handouts", cards, elsewhere: [], goOn: [goOn] }); });
    await both([mine]);
    expect(shown()).toContain("Let this agent hand work to tower?");
    await press("No"); await both([]);
    expect(shown()).toContain("Agents passed work on 50 times without you. Continue?");
    expect([...element.querySelectorAll("[data-permission-card] button")].map(item => item.textContent!.replace("↵", ""))).toEqual(["Continue", "Stop here"]);
    expect(document.activeElement).toBe(button("Stop here"));
    // Nobody could say whether it arrived, so it still waits.
    pressed.mockResolvedValueOnce({ ok: false }); await press("Stop here");
    expect([s.error.mock.lastCall, shown().includes("Continue?")]).toEqual([["Couldn't send your answer", { description: "Zeros couldn't confirm your answer. Try again.", id: `remote-answer-${goOn.askId}` }], true]);
    await press("Continue");
    expect([pressed.mock.calls, shown()]).toEqual([[[mine.askId, false, false], [goOn.askId, false, false], [goOn.askId, true, false]], ""]);
    await show(false); await both([]);
    expect(shown()).toBe("");
  });

  it("offers the project for good where its computer keeps such a choice, with No still first", async () => {
    const [mine] = [card({ always: "Acme web" })];
    await tell([mine]);
    expect([...element.querySelectorAll("[data-permission-card] button")].map(item => item.textContent)).toEqual(expect.arrayContaining([expect.stringContaining("Always allow in Acme web")]));
    expect(document.activeElement).toBe(button("No"));
    await press("Always allow in Acme web");
    expect(pressed.mock.calls).toEqual([[mine!.askId, true, true]]);
    await tell([]);
    const other = card();
    await tell([other]);
    expect(button("Always")).toBeUndefined();
    await press("No");
    expect(pressed.mock.calls.at(-1)).toEqual([other.askId, false, false]);
  });

  it("asks the second question only once the first is settled, and an Enter meant for the first doesn't answer it", async () => {
    const first = card(), second = card(); let settle!: (value: { ok: boolean; result: string }) => void;
    await tell([first, second]);
    pressed.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
    await press("Approve once");
    expect(shown()).toBe("");
    await act(async () => { settle({ ok: true, result: "taken" }); bridge.apply({ kind: "handouts", cards: [second], elsewhere: [] }); });
    expect([shown().includes("hand work to"), document.activeElement === button("No")]).toEqual([true, true]);
    const enter = (repeat = false) => act(async () => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat });
      if (document.activeElement!.dispatchEvent(event)) (document.activeElement as HTMLElement).click();
    });
    await enter(); await enter(true);
    expect(pressed.mock.calls).toEqual([[first.askId, true, false]]);
    // The same key later answers it, with the choice that has the focus.
    await vi.waitFor(async () => { await enter(); expect(pressed).toHaveBeenCalledTimes(2); });
    expect(pressed).toHaveBeenLastCalledWith(second.askId, false, false);
  });

  it.each([
    ["document", "The question on tower was a different one. Read it again, then answer.", false],
    ["time", "The clock on tower or on this device is wrong. Correct it, then answer again.", false],
    ["signature", "tower couldn't confirm it was you. Try again.", false],
    ["app", "This device can't allow work on tower. Answer on another one.", true],
  ] as const)("says why their answer didn't count: %s", async (refused, description, off) => {
    const again = card({ refused });
    await tell([again]);
    expect(s.error.mock.calls).toEqual([["Your answer didn't count", { description, id: `remote-answer-${again.askId}` }]]);
    expect(document.activeElement).toBe(button("No"));
    expect(["Approve once", "No"].map(text => button(text).getAttribute("aria-disabled") === "true")).toEqual([off, off]);
    // Said once, however often the chat is opened.
    await show(false); await show();
    expect(s.error).toHaveBeenCalledTimes(1);
    await press("Approve once");
    expect(pressed.mock.calls).toEqual(off ? [] : [[again.askId, true, false]]);
  });

  it("says that Zeros has paused connections, or that no answer came, and then lets them press again", async () => {
    const mine = card(); await tell([mine]);
    pressed.mockResolvedValueOnce({ ok: false }); await press("Approve once");
    expect([s.error.mock.lastCall, shown().includes("hand work to")]).toEqual([["Couldn't send your answer", { description: "Zeros couldn't confirm your answer. Try again.", id: `remote-answer-${mine.askId}` }], true]);
    pressed.mockResolvedValueOnce({ ok: true, result: "paused" }); await press("Approve once");
    expect([s.error.mock.lastCall, shown()]).toEqual([["Couldn't send your answer", { description: "Zeros has paused connections between computers. Try again later.", id: `remote-answer-${mine.askId}` }], ""]);
  });

  it("says at that call where the question waits when this app isn't paired with the computer, without a card or an alert", async () => {
    const send = (sessionId: string) => call({ operation: "message.send", input: { sessionId, text: "Go on" } });
    const calls = [call(HANDS), send(`remote:${TOWER}:${WORKSPACE}:${CHAT}`), call(HANDS, "completed"), call({ operation: "session.create", input: { text: "Here" } }), send("another-chat"), call({ operation: "computer.list", input: {} })];
    await tell([], [{ workspaceId: WORKSPACE, chatId: CHAT, computer: "tower" }]);
    await show(true, calls);
    const words = "Asking to hand work to tower: Waiting for approval on a device connected to tower";
    expect([...element.querySelectorAll("i")].map(row => row.textContent)).toEqual([words, words, "-", "-", "-", "-"]);
    expect([shown(), marks(), s.notified.mock.calls]).toEqual(["", ["approval", "approval", null], []]);
    await tell([], [{ workspaceId: WORKSPACE, chatId: "other", computer: "tower" }]);
    expect([...element.querySelectorAll("i")].map(row => row.textContent)).toEqual(["-", "-", "-", "-", "-", "-"]);
  });

  it("finds the chat's organization when the list of workspaces has it, and forgets everything when the feature goes off", async () => {
    s.known = false;
    const mine = card(); await tell([mine]); await tell([mine]);
    expect([s.refreshed.mock.calls.length, s.notified.mock.calls, marks()]).toEqual([1, [], [null, null, "running"]]);
    s.known = true;
    await act(async () => { for (const moved of s.moved) moved(); });
    expect([s.notified.mock.calls, marks()[0]]).toEqual([[[id(), mine.askId]], "approval"]);
    await act(async () => { bridge.apply({ kind: "hosts", enabled: false, hosts: [] }); });
    expect([shown(), marks()]).toEqual(["", [null, null, "running"]]);
  });

  it("shows nothing in a hidden chat", async () => {
    await tell([card({ refused: "time" })]);
    await show(false);
    expect(shown()).toBe("");
  });
});
