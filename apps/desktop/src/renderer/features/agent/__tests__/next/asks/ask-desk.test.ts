// @vitest-environment jsdom
// The box belongs to what is asked, and to the chat again after it. Whatever is in it stays somebody's.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAskDesk, type AskDesk, type BoxAsk } from "../../../next/asks/ask-desk";
import { attach, createChat, shows, startClock, type } from "./a-chat";

vi.mock("../../../composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));
vi.mock("../../../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceMentionPaths: vi.fn(async () => []) }));

const ASK: BoxAsk = { placeholder: "Answer", asked: "answer", send: { label: "Send", ready: true } };
let chat: ReturnType<typeof createChat>, desk: AskDesk, taken: string[], own: ReturnType<AskDesk["draft"]>;
const said = (text: string) => ({ json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }, attachments: [] });
const ask = (id: string, open = true, take: Parameters<AskDesk["put"]>[2] = (text, done) => { taken.push(text); done(); }) => act(async () => { desk.put(id, open ? ASK : null, take); });
const over = (id: string) => act(async () => { desk.drop(id); });
const draft = () => { const now = own.serialize(); return now && [now.displayText.trim(), ...now.attachments.map(({ name }) => name)]; };

beforeEach(async () => {
  startClock();
  taken = [];
  chat = createChat();
  await chat.show([]);
  ({ desk } = chat);
  own = desk.draft(chat.box);
});
afterEach(async () => { await chat.off(); vi.restoreAllMocks(); });

describe("the chat's draft while something is asked", () => {
  it("is still the draft, with its files, and not what stands in the box", async () => {
    await type(chat, "Mine");
    await attach(chat, "plan.txt");
    await ask("chat|q|1");
    await type(chat, "An answer");
    expect([shows(chat), draft(), chat.draft]).toEqual([["An answer"], ["Mine", "plan.txt"], "Mine"]);
    await over("chat|q|1");
    expect([shows(chat).slice(1), chat.draft.split(/\s*\n+/)]).toEqual([["plan.txt"], ["Mine", "An answer"]]);
  });

  it("takes a message that comes back, and shows it after the answer", async () => {
    await ask("chat|q|1");
    await act(async () => own.setContent(said("Came back")));
    expect([shows(chat), draft(), desk.view().aside]).toEqual([[""], ["Came back"], true]);
    await over("chat|q|1");
    expect(shows(chat)).toEqual(["Came back"]);
  });

  it("is sent without the answer that stands in the box", async () => {
    await type(chat, "Mine");
    await ask("chat|q|1");
    await type(chat, "An answer");
    await act(async () => { own.followSent(); expect(own.takeOutSent()).toEqual({ left: null }); });
    expect([shows(chat), draft(), desk.view().aside]).toEqual([["An answer"], null, false]);
    await over("chat|q|1");
    expect(shows(chat)).toEqual(["An answer"]);
  });

  it("is gone from the box when it was on its way before the question came", async () => {
    await type(chat, "Mine");
    own.followSent();
    await ask("chat|q|1");
    await act(async () => { own.takeOutSent(); });
    expect(desk.view().aside).toBe(false);
    await over("chat|q|1");
    expect([shows(chat), chat.draft]).toEqual([[""], ""]);
  });

  it("is gone from the box when the question went before the message did", async () => {
    await type(chat, "Mine");
    await ask("chat|q|1");
    own.followSent();
    await over("chat|q|1");
    expect(shows(chat)).toEqual(["Mine"]);
    await act(async () => { own.takeOutSent(); });
    expect(shows(chat)).toEqual([""]);
  });
});

describe("half an answer", () => {
  it("waits for its question while another is open or this one is folded", async () => {
    await type(chat, "Mine");
    await ask("chat|q|1");
    await type(chat, "For one");
    await ask("chat|q|1", false);
    expect(shows(chat)).toEqual(["Mine"]);
    await ask("chat|q|2");
    expect(shows(chat)).toEqual([""]);
    await type(chat, "For two");
    await over("chat|q|2");
    await ask("chat|q|1");
    expect(shows(chat)).toEqual(["For one"]);
    await over("chat|q|1");
    expect(shows(chat)[0]!.split(/\n+/)).toEqual(["Mine", "For two", "For one"]);
  });

  it("outlives the chat's place on the screen, and is the chat's when its question went meanwhile", async () => {
    await ask("chat|q|1");
    await type(chat, "Half");
    await chat.off();
    chat = createChat();
    await chat.show([]);
    ({ desk } = chat);
    await ask("chat|q|1");
    expect(shows(chat)).toEqual(["Half"]);
    await chat.off();
    chat = createChat();
    await chat.show([]);
    ({ desk } = chat);
    await act(async () => desk.strays("other"));
    expect(shows(chat)).toEqual([""]);
    await act(async () => desk.strays("chat"));
    expect([shows(chat), chat.draft]).toEqual([["Half"], "Half"]);
  });
});

describe("Send while something is asked", () => {
  it("answers also without a text", async () => {
    await ask("chat|q|1");
    await act(async () => { expect(desk.submit()).toBe(true); });
    expect(taken).toEqual([""]);
    await over("chat|q|1");
    expect(desk.submit()).toBe(false);
  });

  it("takes the words out wherever they are once the answer counts, and nothing that came since", async () => {
    let done = () => {};
    await type(chat, "Mine");
    await ask("chat|q|1", true, (_text, counts) => { done = counts; });
    await type(chat, "An answer");
    await act(async () => { desk.submit(); });
    await over("chat|q|1");
    expect(shows(chat)[0]!.split(/\n+/)).toEqual(["Mine", "An answer"]);
    await act(async () => done());
    expect([shows(chat), chat.draft]).toEqual([["Mine"], "Mine"]);
  });

  it("leaves words alone that were changed since", async () => {
    let done = () => {};
    await ask("chat|q|1", true, (_text, counts) => { done = counts; });
    await type(chat, "An answer");
    await act(async () => { desk.submit(); });
    await type(chat, " and more");
    await act(async () => done());
    expect(shows(chat)).toEqual(["An answer and more"]);
  });
});

it("has no box of its own where there is none", () => {
  const alone = createAskDesk();
  alone.put("chat|q|1", ASK, () => {});
  alone.settle();
  expect([alone.owns(), alone.submit(), alone.isWriting()]).toEqual([false, false, false]);
});
