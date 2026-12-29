// @vitest-environment jsdom
import { act, createElement, createRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BotMessage, BotSummary } from "../../../platform/cloud-bots";
import { AVATAR_COLORS, type LooseBotAvatar } from "../avatar";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { BotComposer, type BotComposerProps } from "../bot-composer";
import { PendingCard, RestoreBar } from "../bot-dock";
import { BotsSidebar, type BotsSidebarProps } from "../bots-sidebar";
import { BotThread } from "../bot-thread";
import { setSendKey } from "../../settings/send-key";
import { closeAllBots, forgetBotsScope, getBotsNav, openAllBots, openBot } from "../bots-nav";

const avatar = { version: 1 as const, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" };
const bot = (id: string, patch: Partial<BotSummary> = {}): BotSummary => ({
  id, name: id, avatar, revision: 1, updatedAt: "2026-12-18T10:00:00.000Z", lifecycle: "active", activity: "idle", ...patch,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setSendKey("enter");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const render = (element: ReactElement) => act(() => root.render(createElement(TooltipProvider, null, element)));
const press = (target: Element, key: string, init: KeyboardEventInit = {}) =>
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });
const click = (target: Element) => act(() => { (target as HTMLElement).click(); });

describe("BotComposer", () => {
  const props = (patch: Partial<BotComposerProps> = {}): BotComposerProps => ({
    name: "Scout", value: "", onChange: vi.fn(), onSubmit: vi.fn(), agent: "claude", modelSummary: "Opus 5.5 High",
    running: false, stopping: false, onStop: vi.fn(), editing: false, onCancelEdit: vi.fn(), ...patch,
  });

  it("gives its ref the real textarea, so editing a queued message can focus it", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ref = createRef<HTMLTextAreaElement>();
    render(createElement(BotComposer, { ...props(), ref }));
    expect(ref.current).toBe(host.querySelector("[data-bot-input]"));
    expect(error.mock.calls.flat().join(" ")).not.toMatch(/cannot be given refs/);
  });

  it("sends on Enter, breaks the line on Shift+Enter and never sends empty text", () => {
    const onSubmit = vi.fn();
    render(createElement(BotComposer, props({ value: "Check retries", onSubmit })));
    const input = host.querySelector("[data-bot-input]")!;
    press(input, "Enter", { shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    press(input, "Enter");
    expect(onSubmit).toHaveBeenCalledTimes(1);

    const empty = vi.fn();
    render(createElement(BotComposer, props({ value: "   ", onSubmit: empty })));
    press(host.querySelector("[data-bot-input]")!, "Enter");
    expect(empty).not.toHaveBeenCalled();
  });

  it("breaks the line on Enter and sends on ⌘Enter while ⌘Enter is the send key", () => {
    setSendKey("mod-enter");
    const onSubmit = vi.fn();
    render(createElement(BotComposer, props({ value: "Check retries", onSubmit })));
    const input = host.querySelector("[data-bot-input]")!;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => { input.dispatchEvent(enter); });
    expect([enter.defaultPrevented, onSubmit.mock.calls.length]).toEqual([false, 0]);
    press(input, "Enter", { metaKey: true });
    press(input, "Enter", { ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it("cancels an edit on Escape and selects the queue on ArrowUp when empty", () => {
    const onCancelEdit = vi.fn();
    const onArrowUpEmpty = vi.fn();
    render(createElement(BotComposer, props({ editing: true, value: "x", onCancelEdit })));
    press(host.querySelector("[data-bot-input]")!, "Escape");
    expect(onCancelEdit).toHaveBeenCalledTimes(1);
    render(createElement(BotComposer, props({ onArrowUpEmpty })));
    press(host.querySelector("[data-bot-input]")!, "ArrowUp");
    expect(onArrowUpEmpty).toHaveBeenCalledTimes(1);
  });

  it("shows Stop only while a turn runs, and the model in words", () => {
    render(createElement(BotComposer, props()));
    expect(host.querySelector("[data-bot-stop]")).toBeNull();
    expect(host.querySelector("[data-bot-model-pill]")?.textContent).toMatch(/Opus 5\.5 High$/);
    const onStop = vi.fn();
    render(createElement(BotComposer, props({ running: true, onStop })));
    click(host.querySelector("[data-bot-stop]")!);
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

describe("dock", () => {
  it("names the chosen send key where a queued message is edited", () => {
    const card = createElement(PendingCard, {
      kind: "queue", title: "Queued", rows: [{ id: "a", text: "First", editable: true }], action: null, editingId: "a", selectedId: "a",
      onSelect: vi.fn(), onEdit: vi.fn(), onSaveEdit: vi.fn(), onCancelEdit: vi.fn(), onDelete: vi.fn(),
    });
    render(card);
    expect(host.textContent).toContain("↵ save");
    act(() => setSendKey("mod-enter"));
    expect(host.textContent).toContain("Ctrl ↵ save");
  });

  it("lists unsent messages in one card with one action, held back while a row is edited", () => {
    const onClick = vi.fn();
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const card = (disabledReason?: string) => createElement(PendingCard, {
      kind: "queue", title: "2 queued messages", rows: [{ id: "a", text: "First", editable: true }, { id: "b", text: "Second", editable: true }],
      action: { label: "Send", icon: "send", onClick, disabledReason }, editingId: null, selectedId: null,
      onSelect: vi.fn(), onEdit, onSaveEdit: vi.fn(), onCancelEdit: vi.fn(), onDelete,
    });
    render(card());
    expect(host.querySelector("[data-bot-pending-title]")?.textContent).toBe("2 queued messages");
    expect(host.querySelectorAll("[data-bot-queue-row]")).toHaveLength(2);
    click(host.querySelector("[data-bot-pending-action]")!);
    expect(onClick).toHaveBeenCalledTimes(1);
    click(host.querySelector("[data-bot-queue-row='b'] [data-bot-queue-edit]")!);
    expect(onEdit).toHaveBeenCalledWith("b");
    click(host.querySelector("[data-bot-queue-row='a'] [data-bot-queue-delete]")!);
    expect(onDelete).toHaveBeenCalledWith("a");

    render(card("Finish editing first"));
    const action = host.querySelector("[data-bot-pending-action]")!;
    expect(action.getAttribute("aria-disabled")).toBe("true");
    click(action);
    expect(onClick).toHaveBeenCalledTimes(1);
    // No state label, held notice or Sending copy in the card.
    expect(host.textContent).not.toMatch(/Sending|held/i);
  });

  it("replaces the composer with Restore for an archived Bot", () => {
    const onRestore = vi.fn();
    render(createElement(RestoreBar, { name: "Scout", busy: false, onRestore }));
    expect(host.textContent).toContain("Scout is archived");
    click(host.querySelector("[data-bot-restore-action]")!);
    expect(onRestore).toHaveBeenCalledTimes(1);
  });

  it("says when Restore failed, with Retry", () => {
    const onRestore = vi.fn();
    render(createElement(RestoreBar, { name: "Scout", busy: false, failed: true, onRestore }));
    expect(host.textContent).toBe("Couldn’t restore ScoutRetry");
    click(host.querySelector("button")!);
    expect(onRestore).toHaveBeenCalledTimes(1);
  });
});

describe("BotsSidebar", () => {
  const props = (patch: Partial<BotsSidebarProps> = {}): BotsSidebarProps => ({
    bots: [bot("Scout"), bot("Atlas", { lifecycle: "paused" }), bot("Old", { lifecycle: "archived" })],
    error: false, refreshFailed: false, onRetry: vi.fn(), selectedId: "Scout", allOpen: false,
    onSelect: vi.fn(), onNew: vi.fn(), onToggleAll: vi.fn(),
    sessions: [{ id: "s1", kind: "session", title: "Fix checkout retry", repository: "acme/ledger", at: Date.now() }],
    sessionsError: false, onRetrySessions: vi.fn(), onOpenSession: vi.fn(), agent: "claude", ...patch,
  });

  it("lists active Bots with the selected one current, and archived Bots nowhere", () => {
    render(createElement(BotsSidebar, props()));
    expect([...host.querySelectorAll("[data-sidebar-bot]")].map((row) => row.getAttribute("data-sidebar-bot"))).toEqual(["Scout", "Atlas"]);
    expect(host.querySelector("[data-sidebar-bot='Scout'] [aria-current='page']")).not.toBeNull();
    expect(host.querySelector("[data-sidebar-bot='Atlas']")?.textContent).toContain("Paused");
  });

  it("opens a session from its whole row, with no Open pill", () => {
    const onOpenSession = vi.fn();
    render(createElement(BotsSidebar, props({ onOpenSession })));
    const row = host.querySelector("[data-bot-session]")!;
    const buttons = row.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.getAttribute("aria-label")).toBe("Open Fix checkout retry");
    expect(row.textContent).not.toMatch(/\bOpen\b/);
    click(buttons[0]!);
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: "s1" }));
  });

  it("hides Sessions in All Bots and never shows a failed first read as empty", () => {
    render(createElement(BotsSidebar, props({ allOpen: true })));
    expect(host.querySelector("[data-bot-sessions]")).toBeNull();
    render(createElement(BotsSidebar, props({ bots: undefined, error: true })));
    expect(host.querySelector("[data-bot-retry]")).not.toBeNull();
    expect(host.textContent).not.toContain("No active Bots");
  });
});

describe("Bots navigation", () => {
  const scope = JSON.stringify(["user", "org"]);
  afterEach(() => forgetBotsScope(scope));

  it("remembers the open Bot per owner and organization", () => {
    openBot(scope, "Scout");
    expect(getBotsNav(scope).selected).toBe("Scout");
    expect(localStorage.getItem("zeros.bots.selection")).toContain("Scout");
    expect(getBotsNav(JSON.stringify(["other", "org"])).selected).toBeNull();
  });

  it("returns from All Bots to the Bot that was open, if it is still listed", () => {
    openBot(scope, "Scout");
    openAllBots(scope, "archived");
    expect(getBotsNav(scope)).toMatchObject({ view: "all", tab: "archived", previous: "Scout" });
    closeAllBots(scope, (id) => id === "Scout");
    expect(getBotsNav(scope)).toMatchObject({ view: "bot", selected: "Scout" });
  });

  it("forgets a cleared scope's selection", () => {
    openBot(scope, "Scout");
    forgetBotsScope(scope);
    expect(getBotsNav(scope).selected).toBeNull();
  });
});

describe("recovery and retry surfaces", () => {
  it("keeps queued messages in the recovery card, with Recover as its one action", () => {
    const onClick = vi.fn();
    render(createElement(PendingCard, {
      kind: "recovery", title: "Scout’s machine can’t be restored", detail: "The old checkout can’t be recovered.",
      rows: [{ id: "q1", text: "Also check refunds", editable: true }],
      action: { label: "Recover on a new machine", icon: "retry", primary: true, onClick },
      editingId: null, selectedId: null, onSelect: vi.fn(), onEdit: vi.fn(), onSaveEdit: vi.fn(), onCancelEdit: vi.fn(), onDelete: vi.fn(),
    }));
    expect(host.querySelector("[data-bot-pending='recovery'] [data-bot-queue-row='q1']")).not.toBeNull();
    expect(host.querySelectorAll("[data-bot-pending-detail]")).toHaveLength(1);
    click(host.querySelector("[data-bot-pending-action]")!);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("keeps the second way on quieter than the action", () => {
    const onClick = vi.fn();
    render(createElement(PendingCard, {
      kind: "wake", title: "Couldn’t set up Scout", rows: [],
      secondary: { label: "Open setup", icon: "review", onClick }, action: { label: "Retry", icon: "retry", onClick },
      editingId: null, selectedId: null, onSelect: vi.fn(), onEdit: vi.fn(), onSaveEdit: vi.fn(), onCancelEdit: vi.fn(), onDelete: vi.fn(),
    }));
    const [second, action] = [...host.querySelectorAll<HTMLElement>("[data-bot-pending-action]")];
    expect([second!.textContent, action!.textContent]).toEqual(["Open setup", "Retry"]);
    expect(second!.className).toContain("text-fg2");
    expect(action!.className).not.toContain("text-fg2");
  });

  it("puts Retry on the newest failed request's card only, from the wire shape", () => {
    const onRetry = vi.fn();
    render(createElement(BotThread, {
      name: "Scout", avatar, pending: null, live: null, onOpenFile: vi.fn(), onOpenResult: vi.fn(), opening: new Set<string>(), denied: new Set<string>(),
      messages: [
        { id: "t0", role: "user", text: "First", status: "interrupted", createdAt: "2026-12-18T10:00:00.000Z" },
        { id: "t1", role: "user", text: "Why?", status: "failed", createdAt: "2026-12-18T10:01:00.000Z" },
      ],
      retry: { messageId: "t1", onRetry },
    }));
    const cards = [...host.querySelectorAll("[data-bot-turn-failure]")].map((card) => card.textContent!.trim());
    expect(cards).toEqual(["The worker restarted before this turn finished.", "The agent could not complete this request.Retry"]);
    const buttons = host.querySelectorAll<HTMLButtonElement>("[data-bot-turn-failure] button");
    expect(buttons).toHaveLength(1);
    click(buttons[0]!);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("the conversation", () => {
  const thread = (messages: BotMessage[], look: LooseBotAvatar = avatar) => createElement(BotThread, {
    name: "Scout", avatar: look, pending: null, live: null, onOpenFile: vi.fn(), onOpenResult: vi.fn(), opening: new Set<string>(), denied: new Set<string>(), messages,
  });
  const at = "2026-12-18T10:00:00.000Z";

  it("rests the live line's words while Zeros isn't in front", () => {
    let front = true;
    const hasFocus = vi.spyOn(document, "hasFocus").mockImplementation(() => front);
    render(createElement(BotThread, { ...thread([]).props, live: { phase: "working", label: "Reading the logs" } }));
    const resting = () => host.querySelector("[data-bot-activity-label]")!.hasAttribute("data-resting");
    expect(resting()).toBe(false);
    act(() => { front = false; window.dispatchEvent(new Event("blur")); });
    expect(resting()).toBe(true);
    act(() => { front = true; window.dispatchEvent(new Event("focus")); });
    expect(resting()).toBe(false);
    hasFocus.mockRestore();
  });

  it("keeps the newest message in view when something below takes its place, unless the owner scrolled up", () => {
    let resize = () => {};
    vi.stubGlobal("ResizeObserver", class { constructor(listener: () => void) { resize = listener; } observe() {} disconnect() {} });
    render(thread([{ id: "r1", role: "bot", text: "Done.", createdAt: at }]));
    const el = host.querySelector<HTMLElement>("[data-bot-thread]")!;
    Object.defineProperty(el, "scrollHeight", { value: 900 });
    Object.defineProperty(el, "clientHeight", { value: 400, configurable: true });
    act(() => resize());
    expect(el.scrollTop).toBe(900);
    el.scrollTop = 100;
    act(() => { el.dispatchEvent(new Event("scroll", { bubbles: true })); });
    act(() => resize());
    expect(el.scrollTop).toBe(100);
  });

  it("says the words first, then shows the session and the file", () => {
    render(thread([{
      id: "r1", role: "bot", text: "I started a session.", createdAt: at,
      results: [{ id: "s1", kind: "session", title: "Trace the timeout", repository: "acme/ledger" }],
      file: { id: "f1", name: "timeout.md" },
    }]));
    const order = [...host.querySelectorAll(".zeros-agent-md, [data-bot-session-ref], [data-bot-file]")].map((part) => part.textContent);
    expect(order).toEqual(["I started a session.\n", expect.stringContaining("Trace the timeout"), expect.stringContaining("timeout.md")]);
  });

  it("gives an answer the chat's paragraph and code styling", () => {
    render(thread([{ id: "r1", role: "bot", text: "First.\n\nThen `run()`.", createdAt: at }]));
    const words = host.querySelector(".zeros-agent-md")!;
    expect(words.querySelectorAll("p")).toHaveLength(2);
    // Those rules live under the app root's attribute (runtime-content.css).
    expect(words.closest("[data-zeros-root]")).not.toBeNull();
  });

  it("colours the owner's messages after the Bot, and an unknown colour after its fallback", () => {
    const colour = () => (host.querySelector("[data-bot-user-message]")!.closest("[data-bot-color]") as HTMLElement).style.getPropertyValue("--bot-color");
    const ask: BotMessage = { id: "t1", role: "user", text: "Why?", status: "answered", createdAt: at };
    render(thread([ask], { ...avatar, color: AVATAR_COLORS[6] }));
    expect(colour()).toBe(AVATAR_COLORS[6]);
    render(thread([ask], { ...avatar, color: "red;}" }));
    expect(colour()).toBe(AVATAR_COLORS[0]);
  });
});
