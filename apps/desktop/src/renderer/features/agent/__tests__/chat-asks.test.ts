// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatAsks, type ChatAsksProps } from "../chat-asks";
import { clickLater } from "./after-the-wait";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// jsdom has neither.
Element.prototype.scrollIntoView = () => {};
Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
let root: Root | undefined;
const host = document.createElement("div");
document.body.append(host);
const nothing: ChatAsksProps = { chatId: "a", surfaceActive: true, agentName: "Claude", onSay: () => {}, permission: null, handouts: null, question: null, codexPlan: null, claudePlan: null };
const show = (props: Partial<ChatAsksProps>) => {
  root ??= createRoot(host);
  act(() => root!.render(createElement(ChatAsks, { ...nothing, ...props })));
};
const button = (label: string, inside: Element = host) => [...inside.querySelectorAll("button")].find((each) => each.textContent?.includes(label))!;
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.restoreAllMocks(); });

const question = (id: string, text: string): NonNullable<ChatAsksProps["question"]> => ({
  id,
  card: {
    request: {
      sessionId: "a", questionId: id, nativeRequestId: id, source: "native_dialog", blocking: true,
      questions: [{ id: "q", prompt: text, options: [{ id: "1", label: "One" }, { id: "2", label: "Two" }], multiSelect: false, allowOther: true }],
    },
    onRespond: vi.fn(),
    onStop: vi.fn(),
  },
});

describe("what the agent asks", () => {
  it("draws nothing while nothing is asked", () => {
    show({});
    expect(host.textContent).toBe("");
  });

  it("gives an approved plan back to the chat", () => {
    const onApprove = vi.fn();
    show({ claudePlan: { planText: "# Plan", onApprove, onReject: vi.fn() } });
    act(() => clickLater(button("Approve")));
    expect(onApprove).toHaveBeenCalledOnce();
  });

  it("starts afresh with each question, and keeps one that is asked again in the same words", () => {
    show({ question: question("first", "Which one?") });
    const card = host.firstElementChild;
    expect(card?.textContent).toContain("Which one?");
    show({ question: question("first", "Which one?") });
    expect(host.firstElementChild).toBe(card);
    show({ question: question("second", "Which one?") });
    expect(host.firstElementChild).not.toBe(card);
  });

  // Two chats beside each other that both wait. Each drops its ask when it is answered, as the chat's session does.
  const panes = (ask: (settle: (answer: unknown) => void, waiting: boolean) => Partial<ChatAsksProps>) => {
    const answers: string[] = [];
    function Chat({ name }: { name: string }) {
      const [waiting, setWaiting] = useState(true);
      return createElement(ChatAsks, { ...nothing, chatId: name, ...ask(() => { answers.push(name); setWaiting(false); }, waiting) });
    }
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    root = createRoot(host);
    act(() => root!.render(createElement("div", null, ["left", "right"].map((name) =>
      createElement("div", { key: name, "data-pane-root": "", "data-pane-focused": String(name === "right"), id: name }, createElement(Chat, { name }))))));
    // The keys wait a moment after a card comes, for somebody who was writing.
    now.mockReturnValue(5_000);
    const press = (key: string) => act(() => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
    return { answers, press };
  };
  const permission = (onRespond: (answer: unknown) => void): ChatAsksProps["permission"] => ({
    request: { sessionId: "a", toolCall: { toolCallId: "t", title: "Run tests", kind: "execute", status: "pending", rawInput: { command: "pnpm test" } },
      options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }] },
    onRespond, chatId: "a", cwd: null,
  });

  it("answers a permission once, and with the keys only in the pane in front", () => {
    const { answers, press } = panes((settle, waiting) => ({ permission: waiting ? permission(settle) : null }));
    press("Enter");
    expect(answers).toEqual(["right"]);
    press("Enter");
    press("Backspace");
    expect(answers).toEqual(["right"]);
    expect(host.querySelector("#left [data-permission-card]")).not.toBeNull();
    expect(host.querySelector("#right [data-permission-card]")).toBeNull();
  });

  it("answers a question once, and with the keys only in the pane in front", () => {
    const { answers, press } = panes((settle, waiting) => {
      const { id, card } = question("first", "Which one?");
      return { question: waiting ? { id, card: { ...card, onRespond: settle } } : null };
    });
    press("1");
    press("Enter");
    press("1");
    press("Enter");
    expect(answers).toEqual(["right"]);
    expect(host.querySelector("#left")?.textContent).toContain("Which one?");
    expect(host.querySelector("#right")?.textContent).toBe("");
  });
});
