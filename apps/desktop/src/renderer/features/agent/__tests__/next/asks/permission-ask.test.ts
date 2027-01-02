// @vitest-environment jsdom
// The worst that can happen here is a yes nobody gave. One press answers the request it was meant for, and no words are lost.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attach, button, card, click, createChat, down, focusBox, frame, key, later, placeholder, shows, startClock, type, up } from "./a-chat";

vi.mock("../../../composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));
vi.mock("../../../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceMentionPaths: vi.fn(async () => []) }));

const open: ReturnType<typeof createChat>[] = [];
const chatWith = async (waiting: string[], how?: Parameters<typeof createChat>[0]) => {
  const chat = createChat(how);
  open.push(chat);
  await chat.show(waiting.map(id => ({ id })));
  return chat;
};
beforeEach(startClock);
afterEach(async () => { for (const chat of open.splice(0)) await chat.off(); vi.restoreAllMocks(); (document.activeElement as HTMLElement | null)?.blur?.(); });

describe("one press answers one request", () => {
  it("answers only the first of two with a double click", async () => {
    const chat = await chatWith(["a", "b"]);
    later(1_000);
    await click(chat, "Yes", 1);
    later(120);
    await click(chat, "Yes", 2);
    expect(chat.answers).toEqual(["a once"]);
    later(1_000);
    await click(chat, "Yes");
    expect(chat.answers).toEqual(["a once", "b once"]);
  });

  it("takes no click that began before the request was there", async () => {
    const chat = await chatWith(["a"]);
    later(1_000);
    await down(chat, "Yes");
    await chat.show([{ id: "b" }]);
    later(2_000);
    await up(chat, "Yes");
    expect(chat.answers).toEqual([]);
  });

  it("takes no click on a request that changed its words under the pointer", async () => {
    const chat = await chatWith([]);
    await chat.show([{ id: "a", command: "ls" }]);
    later(1_000);
    await down(chat, "Yes");
    await chat.show([{ id: "a", command: "rm -rf build" }]);
    later(400);
    await up(chat, "Yes");
    expect(chat.answers).toEqual([]);
  });

  it("answers only the first while Enter is held down", async () => {
    const chat = await chatWith(["a", "b", "c"]);
    later(1_000);
    await key("Enter");
    for (let at = 0; at < 40; at++) { later(50); await key("Enter", { repeat: true }); }
    expect(chat.answers).toEqual(["a once"]);
  });

  it("answers only the first while Enter is held down on its button", async () => {
    const chat = await chatWith(["a", "b"]);
    later(1_000);
    button(chat, "Yes").focus();
    await key("Enter");
    for (let at = 0; at < 20; at++) { later(50); await key("Enter", { repeat: true }); }
    expect(chat.answers).toEqual(["a once"]);
  });

  it("takes no key that came right with the request", async () => {
    const chat = await chatWith([]);
    await chat.show([{ id: "a" }]);
    await key("Enter");
    await key("Backspace");
    expect(chat.answers).toEqual([]);
  });

  it("sends nothing for a request that was answered elsewhere", async () => {
    const chat = await chatWith(["a", "b"]);
    later(1_000);
    await chat.show([{ id: "b" }]);
    await key("Enter");
    await click(chat, "Yes");
    expect(chat.answers).toEqual([]);
  });

  it("answers in the pane that is in front, never in both", async () => {
    const left = await chatWith(["left"]), right = await chatWith(["right"], { focused: false });
    later(1_000);
    await key("Enter");
    expect([left.answers, right.answers]).toEqual([["left once"], []]);
    button(right, "Yes").focus();
    await key("Enter");
    expect(right.answers).toEqual([]);
    right.focus(true);
    left.focus(false);
    later(1_000);
    await key("Enter");
    expect(right.answers).toEqual(["right once"]);
  });

  it("leaves a key alone that belongs to something else on the page", async () => {
    const chat = await chatWith(["a"]), field = document.body.appendChild(document.createElement("input"));
    later(1_000);
    field.focus();
    await key("Enter");
    await key("Backspace");
    expect(chat.answers).toEqual([]);
    field.remove();
  });

  it("answers what the button says that has the keyboard, not what the key means elsewhere", async () => {
    const chat = await chatWith(["a"]);
    later(1_000);
    button(chat, "No").focus();
    await key("Enter");
    expect(chat.answers).toEqual(["a no"]);
  });

  it("lets ⌘↵ on a button do nothing that the button doesn't say", async () => {
    const chat = await chatWith(["a"]);
    later(1_000);
    button(chat, "Yes").focus();
    await key("Enter", { metaKey: true });
    expect(chat.answers).toEqual([]);
  });

  it("remembers what is always allowed only when that answer counted", async () => {
    const chat = await chatWith(["a"], { holds: true });
    later(1_000);
    await click(chat, "Allow for this chat");
    await chat.show([{ id: "b" }]);
    await chat.settle();
    expect([chat.answers, chat.rules]).toEqual([[], []]);
    later(1_000);
    await key("Enter", { metaKey: true });
    await chat.settle();
    expect([chat.answers, chat.rules]).toEqual([["b always"], ["run b"]]);
  });

  it("leaves ⇧⌘⌫ to Stop", async () => {
    const chat = await chatWith(["a"]);
    later(1_000);
    await key("Backspace", { metaKey: true, shiftKey: true });
    expect(chat.answers).toEqual([]);
  });
});

describe("the box while a permission waits", () => {
  it("answers from the empty box, and never sends the message that waits behind it", async () => {
    const chat = await chatWith([]);
    await type(chat, "Look at the login");
    await chat.show([{ id: "a" }]);
    expect(shows(chat)).toEqual([""]);
    expect(placeholder(chat)).toBe("Tell Claude what to do instead. Your message comes back after that.");
    later(1_000);
    await focusBox(chat);
    await key("Enter");
    expect([chat.answers, chat.sent, shows(chat), chat.draft]).toEqual([["a once"], [], ["Look at the login"], "Look at the login"]);
    expect(placeholder(chat)).toBe(null);
  });

  it("says No with the text that is written for it, and brings the message back", async () => {
    const chat = await chatWith([]);
    await type(chat, "Look at the login");
    await chat.show([{ id: "a" }]);
    later(1_000);
    await focusBox(chat);
    await type(chat, "Use the staging database");
    await key("Backspace");
    await key("Enter", { metaKey: true, shiftKey: true });
    expect(chat.answers).toEqual([]);
    await key("Enter");
    expect([chat.answers, chat.said, chat.sent, shows(chat)]).toEqual([["a no"], ["Use the staging database"], [], ["Look at the login"]]);
  });

  it("keeps the text for the next request out of this one", async () => {
    const chat = await chatWith(["a", "b"]);
    later(1_000);
    await focusBox(chat);
    await type(chat, "Not that");
    await key("Enter");
    expect([chat.answers, chat.said, shows(chat)]).toEqual([["a no"], ["Not that"], [""]]);
    await key("Enter");
    expect(chat.answers).toEqual(["a no"]);
  });

  it("keeps a text that a yes didn't take", async () => {
    const chat = await chatWith(["a"]);
    later(1_000);
    await type(chat, "And then the tests");
    await click(chat, "Yes");
    expect([chat.answers, chat.said, shows(chat)]).toEqual([["a once"], [], ["And then the tests"]]);
  });

  it("keeps files, which no answer takes along", async () => {
    const chat = await chatWith(["a"]);
    later(1_000);
    await focusBox(chat);
    await attach(chat, "log.txt");
    await key("Enter");
    expect(chat.answers).toEqual([]);
    await type(chat, "Read this first");
    await key("Enter");
    expect([chat.answers, chat.said, shows(chat)]).toEqual([["a no"], ["Read this first"], ["", "log.txt"]]);
  });

  it("keeps what was written when the time runs out", async () => {
    const chat = await chatWith([]);
    await type(chat, "Older");
    await chat.show([{ id: "a" }]);
    await type(chat, "Newer");
    await chat.show([]);
    expect([shows(chat)[0]!.split(/\n+/), chat.answers, chat.sent]).toEqual([["Older", "Newer"], [], []]);
  });

  it("holds the text until the answer counts, and loses it with no answer that failed", async () => {
    const chat = await chatWith(["a"], { holds: true });
    later(1_000);
    await focusBox(chat);
    await type(chat, "Not that");
    await key("Enter");
    expect([chat.answers, shows(chat), card(chat) !== null]).toEqual([[], ["Not that"], true]);
    await chat.settle();
    expect([chat.answers, chat.said, shows(chat)]).toEqual([["a no"], ["Not that"], [""]]);
  });

  it("comes as a small button while somebody writes, and leaves their text alone", async () => {
    const chat = await chatWith([]);
    await focusBox(chat);
    await type(chat, "Look at");
    await chat.show([{ id: "a" }]);
    expect([card(chat), shows(chat)]).toEqual([null, ["Look at"]]);
    later(5_000);
    await type(chat, " the login");
    await key("Enter");
    expect([chat.answers, chat.sent]).toEqual([[], ["Look at the login"]]);
    await key("Enter");
    expect(chat.answers).toEqual([]);
    await click(chat, "Needs approval");
    expect(card(chat)).not.toBe(null);
    later(1_000);
    await key("Enter");
    expect(chat.answers).toEqual(["a once"]);
  });

  it("keeps both texts while it is folded", async () => {
    const chat = await chatWith([]);
    await type(chat, "Mine");
    await chat.show([{ id: "a" }]);
    await type(chat, "For the agent");
    await click(chat, "Fold");
    await frame();
    expect(document.activeElement).toBe(button(chat, "Needs approval"));
    expect(shows(chat)).toEqual(["Mine"]);
    await focusBox(chat);
    later(2_000);
    await key("Backspace", { metaKey: true });
    expect(chat.answers).toEqual([]);
    await click(chat, "Needs approval");
    expect(shows(chat)).toEqual(["For the agent"]);
  });

  it("answers nothing for a while after the box was emptied letter by letter", async () => {
    const chat = await chatWith(["a"]);
    later(1_000);
    await focusBox(chat);
    await type(chat, "x");
    await act(async () => { chat.box.editor!.commands.clearContent(true); });
    await key("Backspace");
    expect(chat.answers).toEqual([]);
    later(1_500);
    await key("Backspace");
    expect(chat.answers).toEqual(["a no"]);
  });

  it("gives the text to the chat when the switch goes back to today's side", async () => {
    const chat = await chatWith(["a"]);
    await type(chat, "Half an answer");
    chat.isVisible(false);
    await chat.show();
    expect([shows(chat), chat.desk.owns(), chat.draft]).toEqual([["Half an answer"], false, "Half an answer"]);
  });
});

describe("what has no answer from the start", () => {
  const grave = (id: string) => ({ id, command: "Delete the project", raw: { category: "destructive" } });
  it("takes no Enter for a yes when something is deleted", async () => {
    const chat = await chatWith([]);
    await chat.show([grave("a")]);
    later(1_000);
    await key("Enter");
    await focusBox(chat);
    await key("Enter");
    await key("Enter", { metaKey: true });
    expect([chat.answers, chat.sent]).toEqual([[], []]);
  });
});
