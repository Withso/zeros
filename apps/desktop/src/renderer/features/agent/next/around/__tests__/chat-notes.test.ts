// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatTurnsProps } from "../../../chat-turns";
import { FrameHost, FrameProvider } from "../../look";
import { ChatEnd } from "../chat-end";
import { ChatNotices } from "../chat-notices";
import * as notes from "../chat-note-words";
import { noteSent, sayInChat, solves, useChatNow, type ChatNote, type ChatNow } from "../chat-notes";
import { sayNotSent } from "../say-not-sent";

const mocks = vi.hoisted(() => ({ corner: vi.fn(), next: true }));
vi.mock("../corner", () => ({ sayInCorner: mocks.corner }));
vi.mock("../../../../settings/internal-features", async (load) => ({ ...await load<object>(), isInternalFeatureActive: () => mocks.next }));
vi.mock("../../../../../platform/notify-user", async (load) => ({ ...await load<object>(), backgroundChatToast: () => ({ description: "red-test-check", action: { label: "Open", onClick: () => {} } }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const ends: (() => void)[] = [];
afterEach(() => { for (const end of ends.splice(0)) end(); mocks.corner.mockClear(); mocks.next = true; });

const NOW: ChatNow = { waiting: 0, sending: false, working: false, empty: false, attached: [], model: "opus/high" };
const turn = (id: string) => ({ userPrompt: { id }, recordedTurnId: id, events: [], providerEvents: [] });
function chat({ box = true, ...first }: { box?: boolean; looks?: boolean; turns?: object[]; now?: Partial<ChatNow> } = {}) {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const Now = ({ now }: { now: ChatNow }) => { useChatNow("c1", now); return null; };
  const show = ({ looks = true, turns = [turn("a")], now = {} }: { looks?: boolean; turns?: object[]; now?: Partial<ChatNow> } = {}) => act(() => {
    const props = { chatId: "c1", chat: { agentId: "codex" }, session: { cwd: "/work/shop" }, turns, interactive: looks, surfaceActive: looks, transcriptReadOnly: false, readOnly: false, preparation: null } as unknown as ChatTurnsProps;
    root.render(createElement(FrameProvider, null, box ? createElement(FrameHost, null, createElement("textarea")) : null,
      createElement(Now, { now: { ...NOW, ...now } }) as ReactNode, createElement("main", null, createElement(ChatEnd, props)), createElement(ChatNotices, props)));
  });
  show(first);
  ends.push(() => { act(() => root.unmount()); host.remove(); });
  const open = () => host.querySelector("[data-in-frame]:not(.hidden)");
  const press = (label: string) => act(async () => { [...open()!.querySelectorAll("button")].find((each) => each.textContent === label || each.getAttribute("aria-label") === label)!.click(); });
  return { show, open, press, said: () => host.querySelector("main")!.textContent, buttons: () => [...host.querySelectorAll("[data-round]")].map((each) => each.getAttribute("data-round")) };
}
const say = (note: ChatNote, today = vi.fn()) => { act(() => sayInChat("c1", note, today)); return today; };

describe("where a chat says something", () => {
  it("is today's corner without the new chat, and where there is no box", () => {
    expect(say(notes.COSTS_MORE)).toHaveBeenCalledOnce();
    const { open } = chat({ box: false });
    expect(say(notes.COSTS_MORE)).toHaveBeenCalledOnce();
    expect(open()).toBeNull();
  });
  it("is above the box and nowhere else while somebody looks at it", () => {
    const { open } = chat();
    expect(say(notes.COSTS_MORE)).not.toHaveBeenCalled();
    expect(open()?.textContent).toBe("Next answer costs moreReads the whole chat");
  });
  it("is the corner too while somebody is somewhere else, and there again when they come back", () => {
    const { show, open } = chat({ looks: false });
    expect(say(notes.messagesWait())).toHaveBeenCalledOnce();
    show({ now: { waiting: 2 } });
    say(notes.messagesWait());
    show({ now: { waiting: 2 } });
    expect(open()?.textContent).toContain("Messages are waiting");
  });
  it("is a grey line at the end of the chat for what only happened, until the next message", () => {
    const { open, said } = chat();
    say(notes.RESTARTED);
    expect(said()).toBe("Claude restarted");
    expect(open()).toBeNull();
    act(() => noteSent("c1"));
    expect(said()).toBe("");
  });
  it("shows one and keeps the others as small buttons, what broke first", () => {
    const { open, buttons } = chat();
    say(notes.COSTS_MORE);
    say(notes.goalNot("saved", new Error("x"), () => {}));
    expect(open()?.textContent).toContain("Goal not saved");
    expect(buttons()).toEqual(["note:costs"]);
  });
});

describe("how long it stays", () => {
  it("keeps the cost until the next answer begins, or somebody closes it", async () => {
    const { show, open, press } = chat();
    say(notes.COSTS_MORE);
    act(() => noteSent("c1"));
    expect(open()).not.toBeNull();
    show({ turns: [turn("older"), turn("a")] });
    expect(open()).not.toBeNull();
    show({ turns: [turn("a"), turn("b")] });
    expect(open()).toBeNull();
    say(notes.COSTS_MORE);
    await press("Close");
    expect(open()).toBeNull();
  });
  it("takes the cost back when the model from before is chosen again", () => {
    const { show, open } = chat({ now: { model: "sonnet/high" } });
    say({ ...notes.COSTS_MORE, over: (now) => now.model === "opus/high" });
    show({ now: { model: "sonnet/high" } });
    expect(open()).not.toBeNull();
    show({ now: { model: "opus/high" } });
    expect(open()).toBeNull();
  });
  it.each<[string, ChatNote, Partial<ChatNow>, Partial<ChatNow>]>([
    ["messages wait", notes.messagesWait(), { waiting: 1 }, { waiting: 0 }],
    ["20 messages wait", notes.queueFull(20), { waiting: 20 }, { waiting: 19 }],
    ["still sending", notes.STILL_SENDING, { sending: true }, { sending: false }],
    ["an answer runs", notes.agentStillWorks(), { working: true }, { working: false }],
    ["too long a chip", notes.tooLong({ source: "chat-selection:1", name: "x" }, () => {}), { attached: ["chat-selection:1"] }, { attached: [] }],
    ["the text came back", notes.BACK_IN_BOX, { empty: false }, { empty: true }],
  ])("goes when its reason is gone: %s", (_, note, then, later) => {
    const { show, open } = chat({ now: then });
    say(note);
    show({ now: then });
    expect(open()).not.toBeNull();
    act(() => noteSent("c1"));
    if (note.until === "over") expect(open()).not.toBeNull();
    say(note);
    show({ now: later });
    expect(open()).toBeNull();
  });
});

describe("a message that didn't go out", () => {
  it("says why, and is tried again once per press", async () => {
    let fail!: (error: Error) => void;
    const again = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; })), { open, press } = chat();
    say(notes.notSent(new Error("spawn claude ENOENT"), again));
    expect(open()?.textContent).toBe("Not sentDetailsTry again");
    await press("Details");
    expect(open()?.textContent).toContain("spawn claude ENOENT");
    await press("Try again");
    await press("Try again");
    expect(again).toHaveBeenCalledOnce();
    await act(async () => fail(new Error("still not there")));
    expect(open()?.textContent).toContain("still not there");
  });
  it("is in the corner too, with the way to it, while somebody is somewhere else", () => {
    chat({ looks: false });
    const today = vi.fn();
    act(() => sayNotSent("c1", notes.notSent(new Error("x")), today));
    expect(today).not.toHaveBeenCalled();
    expect(mocks.corner).toHaveBeenCalledExactlyOnceWith({ id: "not-sent:c1", red: true, title: "Message not sent", more: "red-test-check", main: expect.objectContaining({ label: "Open" }) });
  });
  it("goes once the message that waits is out, and keeps the reason it knows", async () => {
    const send = vi.fn(async () => false), { open, press } = chat({ now: { waiting: 2 } });
    say(notes.queuedNotSent(new Error("The agent stopped."), solves("c1", "send-now", send)));
    say(notes.notSentNow());
    expect(open()?.textContent).toBe("Not sentDetailsTry again");
    await press("Try again");
    expect(open()).not.toBeNull();
    send.mockResolvedValue(true);
    await press("Try again");
    expect(open()).toBeNull();
  });
  it("isn't said twice when the message that waits says it, and is today's with the switch off", () => {
    chat();
    const today = vi.fn();
    act(() => sayNotSent("c1", null, today));
    expect(today).not.toHaveBeenCalled();
    expect(mocks.corner).not.toHaveBeenCalled();
    mocks.next = false;
    sayNotSent("c1", null, today);
    expect(today).toHaveBeenCalledOnce();
  });
});

describe("the words", () => {
  it("names what hangs in the box and lets take it out", async () => {
    const remove = vi.fn(), { open, press } = chat({ now: { attached: ["chat-selection:1"] } });
    say(notes.tooLong({ source: "chat-selection:1", name: "chat-selection-2027-01-02_10-00-00.txt" }, remove));
    expect(open()?.textContent).toBe("Chosen words too longWon’t be sentRemove");
    await press("Remove");
    expect(remove).toHaveBeenCalledOnce();
  });
  it("says the size a file may have", () => {
    expect(notes.notAttached([{ name: "summary.png", reason: "Image larger than 20 MB — won't be sent" }])).toMatchObject({ title: "summary.png not attached", more: "Larger than 20 MB" });
    expect(notes.heldBack([{ name: "summary.png", reason: "Image larger than 20 MB — won't be sent" }])).toMatchObject({ title: "Not sent", more: "summary.png larger than 20 MB" });
    expect(notes.heldBack([{ name: "a.png", reason: "too big" }, { name: "b.png" }])).toMatchObject({ more: "2 files can’t be attached", details: "a.png: too big\nb.png" });
  });
  it("never calls a file too large when it is something else", () => {
    const zip = { name: "app.zip", reason: "Archives, installers, disk images, and compiled executables aren't supported" }, large = { name: "a.mov", reason: "File exceeds the 500 MB attachment limit" };
    expect(notes.heldBack([zip])).toMatchObject({ more: "app.zip can’t be attached", details: `app.zip: ${zip.reason}` });
    expect(notes.heldBack([large, { ...large, name: "b.mov" }])).toMatchObject({ more: "2 files are too large" });
    expect(notes.notAttached([zip])).toMatchObject({ title: "app.zip not attached", more: "Archives and programs aren’t supported" });
    expect(notes.notAttached([large, zip])).toMatchObject({ title: "2 files not attached", more: undefined, details: `a.mov: ${large.reason}\napp.zip: ${zip.reason}` });
  });
  it("keeps what was chosen before in sight", () => {
    expect(notes.optionNotChanged("Permissions", "Auto", new Error("x"), () => {})).toMatchObject({ title: "Permissions not changed", more: "Still Auto", details: "x" });
  });
  it("says that an Allow came too late only when it did", () => {
    expect(notes.notAllowed(new Error("This denied action is no longer available to retry.")).title).toBe("Allowed too late, the answer was over");
    expect(notes.notAllowed(new Error("Engine not connected"))).toMatchObject({ title: "Step not allowed", red: true, details: "Engine not connected" });
  });
  it("has five words at most for each reason it knows", () => {
    for (const error of ["The frame context connection is unavailable.", "The selected frame context changed. Send again to use its current selection.", "Too many selected Design targets.", "The cloud workspace identity is unavailable. Reopen this workspace to send.", "Not connected to the cloud workspace yet.", 'Choose a workspace before sending "a.png"', 'The file for "a.png" is unavailable — attach it again before sending']) {
      const { more, details } = notes.reasonOf(new Error(error));
      expect(more?.split(" ").length, error).toBeLessThanOrEqual(5);
      expect(details).toBeUndefined();
    }
  });
});
