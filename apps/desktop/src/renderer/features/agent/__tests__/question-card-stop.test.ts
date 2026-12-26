// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMcpElicitationQuestion } from "@zeros/protocol/mcp-elicitation";

import { QuestionCard } from "../question-card";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import type { QuestionRequest } from "../../../platform/bridge/agent-events";

let host: HTMLDivElement, root: Root;
const onRespond = vi.fn(), onStop = vi.fn();

const question = (change: Partial<QuestionRequest> = {}): QuestionRequest => ({
  sessionId: "s", questionId: "q", nativeRequestId: "n", source: "native_rpc", blocking: true,
  questions: [{ id: "a", prompt: "Which one?", allowOther: true, options: [{ id: "one", label: "One" }, { id: "two", label: "Two" }] }],
  ...change,
}) as QuestionRequest;
const several = question({ questions: ["a", "b", "c"].map(id => ({ id, prompt: `Question ${id}?`, options: [{ id: "one", label: "One" }], allowOther: false })) as never });
const optional = question({ blocking: false });
const mcp = (request: object) => buildMcpElicitationQuestion({
  sessionId: "s", questionId: "q", nativeRequestId: "n", toolCallId: "mcp-elicitation:n", request: { serverName: "Notes", message: "Sign in", ...request } as never, expiresAt: Date.now() + 60_000,
});
const signIn = mcp({ mode: "url", url: "https://notes.example.test/sign-in" });
const form = mcp({ mode: "form", requestedSchema: { type: "object", properties: { name: { type: "string", title: "Name" } }, required: ["name"] } });
const browser = question({ allowDecline: true, questions: [{ id: "a", prompt: "Open it?", presentation: "one_click_approval", options: [{ id: "accept", label: "Allow" }], allowOther: false }] as never });

const show = async (request: QuestionRequest, more: object = {}) => {
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(QuestionCard, { key: request.questionId, request, onRespond, onStop, ...more }))));
  // The card takes no key in its first moment.
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + 10_000);
};
const named = (name: string) => [...host.querySelectorAll("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent) === name);
/** Whether the card took it. */
const escape = async (target: Element = document.body) => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => { target.dispatchEvent(event); });
  return event.defaultPrevented;
};
/** Enter on what has the keyboard. The browser presses a button with it, unless the card took it. */
const enter = async (element: HTMLElement) => {
  element.focus();
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(async () => { if (element.dispatchEvent(event)) element.click(); });
};
const press = (element: Element) => act(async () => { element.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollIntoView = () => {};
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  onRespond.mockReset(); onStop.mockReset();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("an agent's question", () => {
  it("stops the agent on ×, and gives no answer that lets it go on", async () => {
    await show(question());
    await act(async () => named("Stop agent")!.click());
    expect(onStop).toHaveBeenCalledOnce();
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("stops the agent on Esc, also from its own answer field", async () => {
    await show(question());
    expect(await escape()).toBe(true);
    expect(onStop).toHaveBeenCalledOnce();
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true, cancelable: true })); });
    const field = host.querySelector("textarea")!;
    field.focus();
    await escape(field);
    expect(onStop).toHaveBeenCalledTimes(2);
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("leaves an answer field with text on the first Esc, and stops the agent on the next", async () => {
    await show(question());
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true, cancelable: true })); });
    const field = host.querySelector("textarea")!;
    field.focus();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Half an answer");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(await escape(field)).toBe(true);
    expect(onStop).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
    expect(host.textContent! + (host.querySelector("textarea")?.value ?? "")).toContain("Half an answer");
    expect(await escape()).toBe(true);
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("lets the agent go on by itself with Skip", async () => {
    await show(question());
    const skip = named("Skip and let the agent decide")!;
    expect(skip.textContent).toBe("Skip");
    await act(async () => skip.click());
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "dismissed" } });
    expect(onStop).not.toHaveBeenCalled();
  });

  it.each([
    ["Stop agent", 1, []],
    ["Skip and let the agent decide", 0, [[{ outcome: { outcome: "dismissed" } }]]],
  ])("presses %s with Enter from the keyboard, and sends no answer that was picked before", async (name, stops, responses) => {
    await show(question());
    await act(async () => host.querySelector<HTMLButtonElement>("[data-question-option]")!.click());
    await enter(named(name)!);
    expect(onStop).toHaveBeenCalledTimes(stops);
    expect(onRespond.mock.calls).toEqual(responses);
  });

  it("submits the picked answer with Enter on an option", async () => {
    await show(question());
    await act(async () => host.querySelector<HTMLButtonElement>("[data-question-option]")!.click());
    await enter(host.querySelector<HTMLButtonElement>("[data-question-option]")!);
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "answered", answers: [{ questionId: "a", selectedOptionIds: ["one"], freeText: undefined }] } });
  });

  it("says that Skip leaves out every question of a card with several, from any of them", async () => {
    await show(several);
    await act(async () => named("Next question")!.click());
    await act(async () => named("Skip all questions and let the agent decide")!.click());
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "dismissed" } });
  });

  it("does nothing while its computer can't be reached", async () => {
    await show(question(), { disabledReason: "Not connected" });
    for (const name of ["Stop agent", "Skip and let the agent decide"]) {
      expect(named(name)!.getAttribute("aria-disabled")).toBe("true");
      await act(async () => named(name)!.click());
    }
    await escape();
    expect(onStop).not.toHaveBeenCalled();
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("closes as before where the agent can't be stopped from", async () => {
    await show(question(), { onStop: undefined });
    expect(named("Skip and let the agent decide")).toBeUndefined();
    await act(async () => named("Dismiss (agent proceeds with its default)")!.click());
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "dismissed" } });
  });
});

describe("a card that no turn is stopped from", () => {
  it("closes an optional question, which the agent doesn't wait for", async () => {
    await show(optional);
    expect(named("Skip and let the agent decide")).toBeUndefined();
    await act(async () => named("Dismiss (agent keeps working)")!.click());
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "dismissed" } });
    expect(onStop).not.toHaveBeenCalled();
  });

  it("cancels a tool's sign-in request with × and Esc, as its own Cancel does", async () => {
    await show(signIn);
    expect(named("Skip and let the agent decide")).toBeUndefined();
    expect(named("Decline")).toBeDefined();
    await act(async () => named("Cancel request")!.click());
    await act(async () => named("Cancel")!.click());
    await escape();
    expect(onRespond.mock.calls).toEqual(Array(3).fill([{ outcome: { outcome: "dismissed" } }]));
    expect(onStop).not.toHaveBeenCalled();
  });

  it.each([["form", form], ["browser approval", browser]])("dismisses a tool's %s with Esc", async (_kind, request) => {
    await show(request);
    await escape();
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "dismissed" } });
    expect(onStop).not.toHaveBeenCalled();
  });
});

describe("Esc that something else needs", () => {
  const overlay = (html: string) => { document.body.insertAdjacentHTML("beforeend", html); return document.body.lastElementChild!; };

  it.each([
    ["an open menu", '<div role="menu" data-state="open"></div>'],
    ["an open dialog", '<div role="dialog" data-state="open"></div>'],
    ["a picture in full", '<div role="dialog" aria-modal="true"></div>'],
    ["the list that slid out", '<div data-sidebar-peek="open"></div>'],
  ])("closes %s first and stops the agent the next time", async (_name, html) => {
    await show(question());
    const open = overlay(html);
    expect(await escape()).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
    open.remove();
    await escape();
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("closes a menu that is gone before the card hears the key, and nothing more", async () => {
    const menu = overlay('<div role="menu" data-state="open" tabindex="-1"></div>') as HTMLElement;
    // As the app's menus do: they listen in this same phase, and React takes them out before the next listener.
    const closing = () => menu.remove();
    window.addEventListener("keydown", closing, true);
    await show(question());
    menu.focus();
    expect(await escape(menu)).toBe(false);
    window.removeEventListener("keydown", closing, true);
    expect(menu.isConnected).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
    await escape();
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("belongs to the side panel while the person works there", async () => {
    await show(question());
    const panel = overlay('<div data-zeros-column-3=""><i></i></div>');
    await press(panel.firstElementChild!);
    expect(await escape()).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
    await press(host);
    await escape();
    expect(onStop).toHaveBeenCalledOnce();
    // A panel that was closed from inside has nothing left to do with it.
    await press(panel.firstElementChild!);
    panel.setAttribute("inert", "");
    await escape();
    expect(onStop).toHaveBeenCalledTimes(2);
  });

  it("stays with a field of the app that has the keyboard", async () => {
    await show(question());
    const field = overlay("<input>") as HTMLInputElement;
    field.focus();
    expect(await escape(field)).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
  });
});

describe("when the time runs out", () => {
  const soon = { expiresAt: Date.now() + 60_000 };
  it.each([
    ["question", question(soon), "Stops in", "Skips in"],
    ["form", { ...form, ...soon }, "Stops in", "Skips in"],
    ["browser approval", { ...browser, ...soon }, "Stops in", "Skips in"],
    // The turn doesn't wait for it, so it only goes away.
    ["optional question", { ...optional, ...soon }, "Skips in", "Skips in"],
  ])("says what happens to the agent, for a %s", async (_kind, request, cloud, local) => {
    await show(request as QuestionRequest, { expiryStops: true });
    expect(host.querySelector("[role=timer]")!.textContent).toContain(cloud);
    await show(request as QuestionRequest);
    expect(host.querySelector("[role=timer]")!.textContent).toContain(local);
  });
});
