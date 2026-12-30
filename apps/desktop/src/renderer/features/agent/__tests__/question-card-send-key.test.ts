// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { QuestionRequest, QuestionResponse } from "../../../platform/bridge/agent-events";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { setSendKey } from "../../settings/send-key";
import { QuestionCard } from "../question-card";

const error = vi.hoisted(() => vi.fn());
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: { error } }));

let root: Root, host: HTMLDivElement, answers: QuestionResponse[];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollIntoView ??= () => {};
  answers = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  setSendKey("mod-enter");
});
afterEach(() => { act(() => root.unmount()); host.remove(); setSendKey("enter"); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function ask(
  more: { secret?: boolean; multiSelect?: boolean; allowOther?: boolean } = {},
  pages = 1,
  { blocking = true, preset = -1, disabledReason }: { blocking?: boolean; preset?: number; disabledReason?: string } = {},
) {
  const request = {
    sessionId: "s", questionId: "q", nativeRequestId: "n", source: "native_rpc", blocking, allowDecline: false,
    questions: Array.from({ length: pages }, (_, index) => ({ id: String(index), prompt: `Pick for page ${index + 1}`,
      defaultOptionIds: index === preset ? ["a"] : undefined,
      options: [{ id: "a", label: "SQLite" }, { id: "b", label: "Postgres" }], allowOther: true, ...more })),
  } as unknown as QuestionRequest;
  act(() => root.render(createElement(TooltipProvider, null, createElement(QuestionCard, { request, disabledReason, onRespond: answer => { answers.push(answer); } }))));
  // The card is on screen long enough for a key to be an answer.
  vi.spyOn(performance, "now").mockReturnValue(Number.MAX_SAFE_INTEGER);
}
const press = (key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { (document.activeElement ?? window).dispatchEvent(event); });
  return event.defaultPrevented;
};
const write = (value: string) => {
  const field = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.focus();
  });
};

it("adds a line in a written answer with Enter and submits it with ⌘Enter", () => {
  ask();
  press("0");
  write("Both");
  expect([press("Enter"), answers]).toEqual([false, []]);
  expect([press("Enter", { metaKey: true }), answers.length]).toEqual([true, 1]);
});

it("submits a chosen option with Enter, which writes nothing", () => {
  ask();
  press("1");
  press("Enter");
  expect(answers).toHaveLength(1);
});

it("ends a secret with Enter: it is one value", () => {
  ask({ secret: true });
  press("0");
  write("hunter2");
  press("Enter");
  expect(answers).toHaveLength(1);
});

const pick = (index: number) => act(() => host.querySelector<HTMLButtonElement>(`[data-question-option="${index}"]`)!.click());
const note = "only for new tables";
const answer = (selectedOptionIds: string[], freeText?: string, questionId = "0") => ({ questionId, selectedOptionIds, freeText });

it("keeps a single pick through 0, digits and an IME confirmation, then sends both", () => {
  setSendKey("enter");
  ask({ multiSelect: false });
  expect(host.textContent).toContain("Type something…");
  press("2");
  expect(host.textContent).toContain("Add a note…");
  press("0");
  write("新しい表2");
  expect(press("1")).toBe(false);
  press("Enter", { isComposing: true });
  press("Enter");
  expect(answers).toEqual([]);
  act(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true })));
  press("Enter");
  expect(answers).toEqual([{ outcome: { outcome: "answered", answers: [answer(["b"], "新しい表2")] } }]);
});

it.each([false, true])("keeps words written before picks and through replacements (several %s)", multiSelect => {
  ask({ multiSelect });
  press("0");
  write("  " + note + "  ");
  pick(0);
  pick(1);
  expect(host.querySelector("textarea")?.value).toBe("  " + note + "  ");
  press("Enter", { metaKey: true });
  expect(answers).toEqual([{ outcome: { outcome: "answered", answers: [answer(multiSelect ? ["a", "b"] : ["b"], note)] } }]);
});

it.each([false, true])("returns to text alone after clearing the last pick (several %s)", multiSelect => {
  ask({ multiSelect });
  press("2");
  press("0");
  write(note);
  pick(1);
  expect(host.textContent).toContain("Type something…");
  press("Enter", { metaKey: true });
  expect(answers).toEqual([{ outcome: { outcome: "answered", answers: [answer([], note)] } }]);
});

it("keeps each page's answer and drops only a blank note", () => {
  ask({ multiSelect: false }, 2);
  press("2"); press("0"); write(note);
  (document.activeElement as HTMLElement).blur();
  press("ArrowRight"); press("1"); press("0"); write("   ");
  (document.activeElement as HTMLElement).blur();
  press("ArrowLeft");
  expect(host.querySelector("textarea")?.value).toBe(note);
  press("Enter");
  expect(answers).toEqual([{ outcome: { outcome: "answered", answers: [answer(["b"], note), answer(["a"], undefined, "1")] } }]);
});

it("never offers a note on fixed choices", () => {
  ask({ multiSelect: false, allowOther: false });
  press("2"); press("0"); press("2"); press("Enter");
  expect(host.querySelector("[data-question-other]")).toBeNull();
  expect(answers).toEqual([{ outcome: { outcome: "answered", answers: [answer(["b"])] } }]);
});

it("keeps the entire note editable when the answer would exceed the bridge limit", () => {
  ask({ multiSelect: false });
  press("2"); press("0");
  const limit = 1024 * 1024, text = "x".repeat(limit - "Postgres, ".length + 1);
  write(text);
  press("Enter", { metaKey: true });
  expect(answers).toHaveLength(0);
  expect(error).toHaveBeenCalledWith("Couldn't send your answer", expect.objectContaining({ description: "Keep it under 1,048,576 characters." }));
  expect(host.querySelector("textarea")!.value.length).toBe(text.length);
  write(text.slice(1));
  press("Enter", { metaKey: true });
  expect(answers).toHaveLength(1);
});

it("counts only the note against the limit when several picks are allowed", () => {
  ask({ multiSelect: true });
  press("1"); press("2"); press("0");
  const text = "x".repeat(1024 * 1024);
  write(text + "x");
  press("Enter", { metaKey: true });
  expect(answers).toHaveLength(0);
  write(text);
  press("Enter", { metaKey: true });
  expect(answers).toHaveLength(1);
});

const next = () => host.querySelector<HTMLButtonElement>('[aria-label="Next"]')!;
const page = (n: number) => expect(host.querySelector("[data-question-header]")?.textContent).toContain(`Pick for page ${n}`);

it("waits for an answer and Enter on each page, then sends all answers together", () => {
  ask({}, 3);
  expect(next().disabled).toBe(true);
  press("Enter");
  page(1);
  press("1");
  page(1);
  expect(next().disabled).toBe(false);
  expect(next().querySelector("[data-slot=button-shortcut]")).not.toBeNull();
  press("Enter");
  page(2);
  press("2");
  press("Enter");
  page(3);
  press("1");
  expect(answers).toEqual([]);
  expect(host.querySelector('[aria-label="Submit answer"]')).not.toBeNull();
  press("Enter");
  expect(answers).toEqual([{ outcome: { outcome: "answered", answers: [
    answer(["a"]), answer(["b"], undefined, "1"), answer(["a"], undefined, "2"),
  ] } }]);
});

it("wraps to the first missing answer and skips a preset after multiple picks", () => {
  ask({ multiSelect: true }, 4, { preset: 1 });
  press("ArrowRight"); press("ArrowRight"); press("ArrowRight");
  pick(0); pick(1);
  page(4);
  act(() => next().click());
  page(1);
  press("1"); press("Enter");
  page(3);
  press("2"); press("Enter");
  expect(answers).toEqual([{ outcome: { outcome: "answered", answers: [
    answer(["a"]), answer(["a"], undefined, "1"), answer(["b"], undefined, "2"), answer(["a", "b"], undefined, "3"),
  ] } }]);
});

it.each(["enter", "mod-enter"] as const)("advances a written answer using the configured %s shortcut", key => {
  setSendKey(key);
  ask({}, 2);
  press("0");
  write(note);
  if (key === "mod-enter") {
    expect(press("Enter")).toBe(false);
    page(1);
  }
  press("Enter", { metaKey: key === "mod-enter" });
  page(2);
  expect(answers).toEqual([]);
});

it("only advances an optional question with focus inside the card", () => {
  ask({}, 2, { blocking: false, preset: 0 });
  expect(press("Enter")).toBe(false);
  page(1);
  host.querySelector<HTMLButtonElement>("[data-question-option]")!.focus();
  press("Enter");
  page(2);
  expect(answers).toEqual([]);
});

it("blocks both Next and Enter when the computer is offline", () => {
  ask({}, 2, { disabledReason: "Not connected", preset: 0 });
  expect(next().getAttribute("aria-disabled")).toBe("true");
  act(() => next().click());
  press("Enter");
  page(1);
  expect(answers).toEqual([]);
});
