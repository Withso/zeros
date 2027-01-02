// @vitest-environment jsdom
// Cards that ask for an answer follow one another at the same place. One press answers the card it was meant for, never the next.
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocalCommandApprovalCard, type LocalCommandApproval } from "../local-command-card";
import { PermissionCard } from "../permission-card";
import { PlanReviewCard } from "../plan-review-card";
import { QuestionCard } from "../question-card";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import type { QuestionRequest, QuestionResponse, RequestPermissionRequest, RequestPermissionResponse } from "../../../platform/bridge/agent-events";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

let host: HTMLDivElement, root: Root, clock = 0;
beforeEach(() => {
  // Each test starts long after the presses of the one before.
  clock += 60_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const show = (card: ReactElement | null) => act(async () => root.render(createElement(TooltipProvider, null, card)));
const later = (ms: number) => { clock += ms; };
const button = (name: string) => {
  const found = [...host.querySelectorAll("button")].find(element => (element.getAttribute("aria-label") ?? element.textContent ?? "").startsWith(name));
  if (!found) throw new Error(`No button ${name} in: ${host.textContent}`);
  return found;
};
const at = { clientX: 300, clientY: 400 };
const mouse = (type: string, target: string | Element, detail: number, place = at) => act(async () => {
  (typeof target === "string" ? button(target) : target).dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail, ...place }));
});
/** One click as a browser sends it. `detail` counts the clicks in a row. */
const click = async (target: string | Element, detail = 1, place = at) => { for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) await mouse(type, target, type === "pointerdown" ? 0 : detail, place); };
/** The end of a tap. */
const lift = async (target: string) => { for (const type of ["mousedown", "mouseup", "click"]) await mouse(type, target, 1); };
const option = (label: string) => [...host.querySelectorAll<HTMLElement>("[data-question-option]")].find(element => element.textContent?.includes(label))!;
/** Enter on the focused button, with the click that the browser makes of it. */
const enter = (name: string, repeat = false) => act(async () => {
  const at = button(name);
  at.focus();
  if (at.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat }))) at.click();
});

const permission = (toolCallId: string, extra: Partial<RequestPermissionRequest> = {}) => ({
  sessionId: "s",
  toolCall: { toolCallId, title: `Run ${toolCallId}`, kind: "execute", status: "pending", rawInput: { command: toolCallId } },
  options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }],
  ...extra,
}) as unknown as RequestPermissionRequest;
const question = (questionId: string, extra: Record<string, unknown> = {}, asked: Record<string, unknown> = {}) => ({
  sessionId: "s", questionId, nativeRequestId: questionId, source: "native_rpc", blocking: true,
  questions: [{ id: "a", prompt: `Question ${questionId}?`, options: [{ id: "one", label: "One" }, { id: "two", label: "Two" }], ...asked }], ...extra,
}) as unknown as QuestionRequest;

/** What waits, the first in front, as the chat shows it: an answer takes the first away and the next stands there at once. */
function queue<R>(ids: string[], draw: (id: string, onAnswer: (response: R) => void) => ReactElement) {
  const answered: string[] = [], waiting = [...ids];
  const next = (): Promise<void> => show(waiting.length === 0 ? null : draw(waiting[0]!, () => { answered.push(waiting.shift()!); void next(); }));
  return { answered, waiting, next };
}

const oneClick = { presentation: "one_click_approval", options: [{ id: "accept", label: "Allow once" }] };
const form = (id: string) => question(id, { mcpForm: { server: "Linear", message: id }, allowDecline: true }, { mcpField: { label: "File" }, options: [], allowOther: true, defaultFreeText: "one" });
const command = (requestId: string) => ({ requestId, macName: "Studio", workspaceName: "W", chatTitle: "C", command: requestId, timeoutMs: 1_000 }) satisfies LocalCommandApproval;
const CARDS: [name: string, yes: string, draw: (id: string, onAnswer: (response: unknown) => void) => ReactElement][] = [
  ["a permission", "Yes", (id, onRespond) => createElement(PermissionCard, { request: permission(id), permissionId: id, onRespond })],
  ["a permission that is refused", "No", (id, onRespond) => createElement(PermissionCard, { request: permission(id), permissionId: id, onRespond })],
  ["a permission answered for once", "Approve once", (id, onRespond) => createElement(PermissionCard, { request: permission(id, { requiresExplicitApproval: true, approveOnce: true }), permissionId: id, onRespond })],
  ["a permission with its own choices", "Allow once", (id, onRespond) => createElement(PermissionCard, { request: permission(id, { useOptionNames: true }), permissionId: id, onRespond })],
  ["a connected tool", "Allow once", (id, onRespond) => createElement(PermissionCard, { request: permission(id, { mcpTool: { server: "Linear", tool: "Create issue", readOnly: false } } as never), permissionId: id, onRespond })],
  ["a question that is skipped", "Skip", (id, onRespond) => createElement(QuestionCard, { key: id, request: question(id), onRespond, onStop: () => {} })],
  ["a question that is closed", "Dismiss", (id, onRespond) => createElement(QuestionCard, { key: id, request: question(id), onRespond })],
  ["a question with one click", "Allow once", (id, onRespond) => createElement(QuestionCard, { key: id, request: question(id, {}, oneClick), onRespond })],
  ["a question with one click that is refused", "Deny", (id, onRespond) => createElement(QuestionCard, { key: id, request: question(id, {}, oneClick), onRespond })],
  ["a form that is declined", "Decline", (id, onRespond) => createElement(QuestionCard, { key: id, request: form(id), onRespond })],
  ["a plan", "Approve", (id, onAnswer) => createElement(PlanReviewCard, { planId: id, planText: id, onApprove: () => onAnswer(null), onReject: () => {} })],
  ["a plan that is rejected", "Reject", (id, onAnswer) => createElement(PlanReviewCard, { planId: id, planText: id, onApprove: () => {}, onReject: () => onAnswer(null) })],
  ["a command for a computer", "Yes", (id, onDecide) => createElement(LocalCommandApprovalCard, { key: id, request: command(id), onDecide })],
  ["a command for a computer that is refused", "Deny", (id, onDecide) => createElement(LocalCommandApprovalCard, { key: id, request: command(id), onDecide })],
];

/** The same request again, with other words where `changed`, as the app rewrites it while it's open. */
const reworded = (element: ReactElement, changed: boolean) => {
  const { request, planText } = element.props as { request?: object; planText?: string };
  const again = JSON.parse(JSON.stringify(request ?? {}), (key, value: unknown) => changed && ["title", "prompt", "message", "command"].includes(key) ? `${value as string} and 2 more files` : value) as object;
  return cloneElement(element, (request ? { request: again } : { planText: changed ? `${planText} and 2 more files` : planText }) as never);
};

describe.each(CARDS)("%s", (_, yes, draw) => {
  it.each([["a click", () => click(yes)], ["Enter", () => enter(yes)]])("waits again for %s when its words change while it's open, and not when it only comes again", async (__, press) => {
    const answered: unknown[] = [], card = draw("first", () => answered.push(1));
    await show(card);
    later(1_000);
    await show(reworded(card, true));
    later(30);
    await press();
    expect(answered).toEqual([]);
    later(1_000);
    await show(reworded(reworded(card, true), false));
    later(30);
    await press();
    expect(answered).toHaveLength(1);
  });


  const two = () => queue(["first", "second", "third"], draw);

  it("is answered by the first of two clicks, and the next one by a click after the wait", async () => {
    const asks = two();
    await asks.next();
    later(1_000);
    await click(yes, 1);
    later(90);
    await click(yes, 2);
    expect(asks.answered).toEqual(["first"]);
    later(600);
    await click(yes, 1);
    expect(asks.answered).toEqual(["first", "second"]);
  });

  it("counts clicks in a row as one, however long the row is", async () => {
    const asks = two();
    await asks.next();
    later(1_000);
    for (let i = 0; i < 8; i++) { await click(yes, 1); later(120); }
    expect(asks.answered).toEqual(["first"]);
    // A system with a slow double click counts for itself.
    later(600);
    await click(yes, 1);
    later(700);
    await click(yes, 2);
    expect(asks.answered).toEqual(["first", "second"]);
  });

  it("takes no click for a moment when another one stands there", async () => {
    const asks = two();
    await asks.next();
    later(1_000);
    asks.waiting.shift();
    await asks.next();
    later(30);
    await click(yes);
    expect(asks.answered).toEqual([]);
    later(600);
    await click(yes);
    expect(asks.answered).toEqual(["second"]);
  });

  it("takes no press that began on the one before, however late the button is let go", async () => {
    const asks = two();
    await asks.next();
    later(1_000);
    await mouse("pointerdown", yes, 0);
    await mouse("mousedown", yes, 1);
    asks.waiting.shift();
    await asks.next();
    later(900);
    await mouse("mouseup", yes, 1);
    await mouse("click", yes, 1);
    expect(asks.answered).toEqual([]);
  });

  it("counts a finger from its touch", async () => {
    const asks = two();
    await asks.next();
    later(1_000);
    await mouse("pointerdown", yes, 0);
    later(40);
    asks.waiting.shift();
    await asks.next();
    later(313);
    await lift(yes);
    expect(asks.answered).toEqual([]);
    later(600);
    await mouse("pointerdown", yes, 0);
    later(900);
    await lift(yes);
    expect(asks.answered).toEqual(["second"]);
  });

  it("is answered right after a scroll that began on it", async () => {
    const asks = two();
    await mouse("pointerdown", document.body, 0);
    await asks.next();
    later(100);
    await mouse("pointercancel", document.body, 0);
    later(200);
    await click(yes);
    expect(asks.answered).toEqual(["first"]);
  });

  it("takes no Enter that is held down since the one before", async () => {
    const asks = two();
    await asks.next();
    later(1_000);
    await enter(yes);
    expect(asks.answered).toEqual(["first"]);
    for (let i = 0; i < 12; i++) { later(40); await enter(yes, true); }
    expect(asks.answered).toEqual(["first"]);
    later(100);
    await enter(yes);
    expect(asks.answered).toEqual(["first", "second"]);
  });

  it("is answered by a screen reader, which presses nothing", async () => {
    const asks = two();
    await asks.next();
    later(1_000);
    await act(async () => button(yes).click());
    expect(asks.answered).toEqual(["first"]);
    later(300);
    await act(async () => button(yes).click());
    expect(asks.answered).toEqual(["first", "second"]);
  });
});

it("holds back only answers: Copy on a plan, a choice and the next question work at once", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  await show(createElement(PlanReviewCard, { planId: "p", planText: "the plan", onApprove: () => {}, onReject: () => {} }));
  await click("Copy");
  expect(writeText).toHaveBeenCalledWith("the plan");
  vi.unstubAllGlobals();

  const answers: QuestionResponse[] = [];
  await show(createElement(QuestionCard, { request: question("q"), onRespond: (response: QuestionResponse) => answers.push(response) }));
  await click(option("Two"), 1, { clientX: 100, clientY: 300 });
  later(300);
  await click("Submit");
  expect(answers).toEqual([{ outcome: { outcome: "answered", answers: [expect.objectContaining({ selectedOptionIds: ["two"] })] } }]);

  // Next answers nothing, so it doesn't even wait for the card to have landed.
  const several = question("several");
  several.questions.push({ ...several.questions[0]!, id: "b", prompt: "And then?" });
  await show(createElement(QuestionCard, { key: "several", request: several, onRespond: (response: QuestionResponse) => answers.push(response) }));
  await click(option("One"), 1, { clientX: 100, clientY: 300 });
  later(50);
  await click("Next");
  expect(host.textContent).toContain("And then?");
  expect(answers).toHaveLength(1);
});

it("takes an answer right after a click somewhere else, and not one in a row with it at the same place", async () => {
  const asks = queue(["first", "second"], CARDS[0]![2]), elsewhere = document.body.appendChild(document.createElement("div"));
  await asks.next();
  later(1_000);
  await click(elsewhere, 1, { clientX: 300, clientY: 40 });
  asks.waiting.shift();
  await asks.next();
  later(361);
  await click("Yes");
  expect(asks.answered).toEqual(["second"]);

  const more = queue(["third"], CARDS[0]![2]);
  later(1_000);
  await click(elsewhere);
  await more.next();
  later(361);
  await click("Yes");
  expect(more.answered).toEqual([]);
  elsewhere.remove();
});

it("doesn't wait again when the same request is delivered once more", async () => {
  const onRespond = vi.fn<(response: RequestPermissionResponse) => void>();
  await show(createElement(PermissionCard, { request: permission("a"), permissionId: "a", onRespond }));
  later(1_000);
  await show(createElement(PermissionCard, { request: permission("a"), permissionId: "a", onRespond }));
  later(20);
  await click("Yes");
  expect(onRespond).toHaveBeenCalledOnce();
});
