// @vitest-environment jsdom
import { act, createElement, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { arrange, changeFrame, EMPTY_FRAME, type FrameChange, type FramePiece } from "../frame-order";
import { FrameHost, FrameProvider, InFrame, useFrame } from "../in-frame";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// jsdom has neither.
const frames: (() => void)[] = [];
Object.assign(globalThis, { CSS: { escape: (text: string) => text }, requestAnimationFrame: (run: () => void) => frames.push(run) });
const painted = () => { for (const run of frames.splice(0)) run(); };

const piece = (id: string, rank: FramePiece["rank"], needsYou = false): FramePiece => ({ id, rank, button: { say: id, needsYou } });
const after = (...changes: FrameChange[]) => changes.reduce(changeFrame, EMPTY_FRAME);
/** One after the other: each is seen before the next one comes. */
const put = (...pieces: FramePiece[]): FrameChange[] => pieces.flatMap((each) => [{ put: each }, { seen: true }]);
const together = (...pieces: FramePiece[]): FrameChange[] => pieces.map((each) => ({ put: each }));
/** What is open, then the small buttons. */
const names = (...changes: FrameChange[]) => { const { open, buttons } = arrange(after(...changes)); return [open?.id ?? null, buttons.map((each) => each.id)]; };

describe("what stands above the box", () => {
  const waiting = piece("waiting", "waiting"), agents = piece("agents", "beside"), wrong = piece("wrong", "wrong"), plan = piece("plan", "plan", true), question = piece("question", "question", true), permission = piece("permission", "permission", true);

  it("opens the first in line, and makes all others small buttons, the ones that need somebody first", () => {
    expect(names()).toEqual([null, []]);
    expect(names(...put(waiting))).toEqual(["waiting", []]);
    expect(names(...put(waiting, agents, wrong, question))).toEqual(["question", ["agents", "wrong", "waiting"]]);
    expect(names(...put(waiting, wrong), { fold: "wrong" })).toEqual(["waiting", ["wrong"]]);
  });

  it("opens the permission first, then the question, then the plan, when they came together in any order", () => {
    for (const [first, second, third] of [[plan, question, permission], [permission, question, plan], [question, plan, permission]]) {
      const all = together(first, second, third);
      expect(names(...all)).toEqual(["permission", expect.arrayContaining(["question", "plan"])]);
      expect(names(...all, { seen: true }, { take: "permission" })).toEqual(["question", ["plan"]]);
    }
  });

  it("keeps open what waits for an answer, whatever comes meanwhile", () => {
    const both = put(question, permission);
    expect(names(...both)).toEqual(["question", ["permission"]]);
    expect(names(...both, { take: "question" })).toEqual(["permission", []]);
    expect(names(...both, { fold: "question" })).toEqual(["permission", ["question"]]);
    expect(names(...both, { open: "permission" })).toEqual(["permission", ["question"]]);
    expect(names(...both, { fold: "question" }, { seen: true }, { take: "permission" })).toEqual([null, ["question"]]);
    expect(names(...both, { open: "permission" }, { take: "permission" })).toEqual(["question", []]);
    expect(names(...put(plan, question, permission))).toEqual(["plan", ["question", "permission"]]);
  });

  it("goes on with the next of the same kind after an answer", () => {
    const second = piece("second", "question", true);
    expect(names(...put(question, permission, second), { take: "question" })).toEqual(["second", ["permission"]]);
    expect(names(...put(question, permission, second), { take: "question" }, { take: "second" })).toEqual(["permission", []]);
  });

  it("gives way to what needs somebody, when what was opened by hand doesn't", () => {
    const opened = [...put(waiting, wrong), { open: "waiting" }];
    expect(names(...opened)).toEqual(["waiting", ["wrong"]]);
    expect(names(...opened, ...put(question))).toEqual(["question", ["wrong", "waiting"]]);
    expect(names(...opened, { put: question, writes: true })).toEqual(["waiting", ["question", "wrong"]]);
    // What nobody has to answer leaves it there too.
    expect(names(...opened, ...put({ ...piece("aside", "question"), comesSmall: true }))[0]).toBe("waiting");
  });

  it("opens the list of what goes on beside the chat only when asked, holds it, and brings the question back after it", () => {
    expect(names(...put(agents))).toEqual([null, ["agents"]]);
    const list = [...put(agents, question), { open: "agents" }];
    expect(names(...list)).toEqual(["agents", ["question", "agents"]]);
    expect(names(...list, ...put(permission))).toEqual(["agents", ["question", "permission", "agents"]]);
    expect(names(...list, ...put(permission), { fold: "agents" })).toEqual(["question", ["permission", "agents"]]);
    expect(names(...list, { fold: "agents" }, { fold: "question" })).toEqual([null, ["question", "agents"]]);
  });

  it("leaves small what came behind the open list, also when what was open before it is gone", () => {
    const behind = [...put(waiting, agents), { open: "agents" }, ...put(permission, wrong)];
    expect(names(...behind)).toEqual(["agents", ["permission", "agents", "wrong"]]);
    expect(names(...behind, { fold: "agents" }, { seen: true })).toEqual(["waiting", ["permission", "agents", "wrong"]]);
    expect(names(...behind, { open: "permission" })).toEqual(["permission", ["agents", "wrong", "waiting"]]);
    const answered = [...put(question, permission, agents), { open: "agents" }, { seen: true } as const, { take: "question" }];
    expect(names(...answered, { fold: "agents" }, { seen: true })).toEqual([null, ["permission", "agents"]]);
  });

  it("starts as its small button when nobody has to answer, and opens when asked", () => {
    const aside = { ...piece("aside", "question"), comesSmall: true };
    expect(names(...put(aside))).toEqual([null, ["aside"]]);
    expect(names(...put(waiting, aside))).toEqual(["waiting", ["aside"]]);
    expect(names(...put(waiting, aside), { open: "aside" }, ...put({ ...aside, button: { say: "2 questions" } }))).toEqual(["aside", ["waiting"]]);
  });

  it("shows three small buttons at most, always the one of the open list, and folds nothing that would find no room", () => {
    const room = (...changes: FrameChange[]) => arrange(after(...changes)).canFold;
    const four = [...put(waiting, agents), { put: question, writes: true }, { put: permission, writes: true }];
    expect(names(...four)).toEqual(["waiting", ["question", "permission", "agents"]]);
    expect(room(...four)).toBe(false);
    expect(room(...put(waiting, agents, question))).toBe(true);
    // Whoever opens another one finds it among the small ones again.
    expect(names(...four, { open: "permission" })).toEqual(["permission", ["question", "agents", "waiting"]]);
    const list = [...four, { put: plan, writes: true }, { open: "agents" }];
    expect(names(...list)).toEqual(["agents", ["question", "permission", "agents"]]);
    expect(room(...list)).toBe(true);
  });

  it("changes nothing for a piece that says the same again", () => {
    const now = after(...put(question, waiting));
    expect(changeFrame(now, { put: piece("question", "question", true) })).toBe(now);
    expect(changeFrame(now, { take: "never there" })).toBe(now);
  });
});

describe("pieces that hang themselves into the frame", () => {
  let root: Root | undefined;
  const host = document.createElement("div");
  document.body.append(host);
  afterEach(() => { act(() => root?.unmount()); root = undefined; });
  const draw = (node: ReactNode) => { root ??= createRoot(host); act(() => root!.render(node)); };
  const open = () => [...host.querySelectorAll<HTMLElement>("[data-in-frame]")].filter((each) => !each.hasAttribute("inert")).map((each) => each.dataset.inFrame);
  const rounds = () => [...host.querySelectorAll<HTMLElement>("[data-round]")].map((each) => each.dataset.round);
  const press = (id: string) => act(() => host.querySelector<HTMLElement>(`[data-round="${id}"]`)!.click());

  function Field({ fold }: { fold?: () => void }) {
    const [text, setText] = useState("");
    return createElement("div", null, createElement("output", null, text), createElement("button", { className: "write", onClick: () => setText("half") }), fold && createElement("button", { className: "fold", onClick: fold }));
  }
  const question = (id = "q") => createElement(InFrame, { key: id, id, rank: "question", button: { say: "1 question", needsYou: true }, children: ({ fold }) => createElement(Field, { fold }) });
  const rows = createElement(InFrame, { key: "w", id: "w", rank: "waiting", button: { say: "2 messages wait" }, children: () => "rows" });
  const chat = (pieces: ReactNode, box: { isWriting?: () => boolean; focusBox?: () => void } | null = {}) =>
    createElement(FrameProvider, null, createElement("div", null, pieces), box && createElement(FrameHost, { ...box, children: createElement("textarea") }));

  it("folds into a small button and comes back with what was begun", () => {
    draw(chat([rows, question()]));
    expect(open()).toEqual(["q"]);
    expect(rounds()).toEqual(["w"]);
    act(() => host.querySelector<HTMLElement>(".write")!.click());
    act(() => host.querySelector<HTMLElement>(".fold")!.click());
    expect(open()).toEqual(["w"]);
    expect(rounds()).toEqual(["q"]);
    painted();
    expect(document.activeElement?.getAttribute("data-round")).toBe("q");
    press("q");
    expect(open()).toEqual(["q"]);
    expect(host.querySelector("output")?.textContent).toBe("half");
    painted();
    expect(document.activeElement?.getAttribute("data-in-frame")).toBe("q");
  });

  it("opens the next question although the last one was folded, and the waiting rows come back by themselves", () => {
    draw(chat([rows, question("q1")]));
    act(() => host.querySelector<HTMLElement>(".fold")!.click());
    draw(chat([rows, question("q2")]));
    expect(open()).toEqual(["q2"]);
    draw(chat([rows]));
    expect(open()).toEqual(["w"]);
    expect(rounds()).toEqual([]);
  });

  it("comes as its small button while somebody writes, and never moves the box", () => {
    let writes = true;
    draw(chat([rows], { isWriting: () => writes }));
    const box = host.querySelector("textarea");
    draw(chat([rows, question()], { isWriting: () => writes }));
    expect(open()).toEqual(["w"]);
    expect(rounds()).toEqual(["q"]);
    writes = false;
    draw(chat([rows, question()], { isWriting: () => writes }));
    expect(open()).toEqual(["w"]);
    press("q");
    expect(open()).toEqual(["q"]);
    expect(host.querySelector("textarea")).toBe(box);
  });

  it("gives the keyboard to the box when an answer was given with it, and only then", () => {
    let asked = 0;
    const box = { focusBox: () => void asked++ };
    draw(chat([question("q1")], box));
    host.querySelector<HTMLElement>(".write")!.focus();
    draw(chat([question("q2")], box));
    painted();
    expect(asked).toBe(1);
    host.querySelector<HTMLElement>("textarea")!.focus();
    draw(chat([], box));
    painted();
    expect(asked).toBe(1);
  });

  it("gives the keyboard to the box when something that needs somebody took the place of what had it", () => {
    let asked = 0;
    const box = { focusBox: () => void asked++ };
    const waits = createElement(InFrame, { key: "w", id: "w", rank: "waiting", button: { say: "2 messages wait" }, children: () => createElement("button", { className: "row" }) });
    draw(chat([waits], box));
    host.querySelector<HTMLElement>(".row")!.focus();
    draw(chat([waits], box));
    painted();
    expect(asked).toBe(0);
    draw(chat([waits, question()], box));
    expect(open()).toEqual(["q"]);
    painted();
    expect(asked).toBe(1);
  });

  it("asks only the box of its own chat, although the one beside it has a piece of the same name", () => {
    const asked: string[] = [];
    const waits = createElement(InFrame, { key: "w", id: "w", rank: "waiting", button: { say: "2 messages wait" }, children: () => createElement("button", { className: "row" }) });
    const both = (piece: ReactNode) => draw(createElement("div", null, ...["left", "right"].map((side) => createElement("div", { key: side, id: side }, chat([piece], { focusBox: () => void asked.push(side) })))));
    both(waits);
    host.querySelector<HTMLElement>("#right .row")!.focus();
    both(question());
    painted();
    expect(asked).toEqual(["right"]);
  });

  it("leaves the keyboard where somebody took it before the change was drawn", () => {
    draw(createElement("div", null, chat([rows, question()]), createElement("input")));
    const other = host.querySelector("input")!, fold = host.querySelector<HTMLElement>(".fold")!;
    fold.focus();
    act(() => fold.click());
    other.focus();
    painted();
    expect(document.activeElement).toBe(other);
    host.querySelector<HTMLElement>("[data-round=q]")!.focus();
    press("q");
    other.focus();
    painted();
    expect(document.activeElement).toBe(other);
  });

  it("opens the first in line on the first drawing, whatever order the code has", () => {
    const ask = (id: string, rank: FramePiece["rank"]) => createElement(InFrame, { key: id, id, rank, button: { say: id, needsYou: true }, children: () => id });
    draw(chat([ask("plan", "plan"), ask("question", "question"), ask("permission", "permission")]));
    expect(open()).toEqual(["permission"]);
    // Seen by now, so it stays although something comes that stands before it.
    draw(chat([ask("plan", "plan")]));
    draw(chat([ask("plan", "plan"), ask("permission", "permission")]));
    expect(open()).toEqual(["plan"]);
  });

  it("has no way to fold what would find no small button, and the keyboard never ends on the page", () => {
    const small = (id: string, rank: FramePiece["rank"]) => createElement(InFrame, { key: id, id, rank, button: { say: id }, comesSmall: true, children: () => id });
    draw(chat([question(), small("a", "beside"), small("b", "wrong"), small("c", "waiting")]));
    expect(open()).toEqual(["q"]);
    expect(rounds()).toEqual(["a", "b", "c"]);
    expect(host.querySelector("[data-in-frame=q] .fold")).toBeNull();
    press("b");
    painted();
    expect(open()).toEqual(["b"]);
    expect(rounds()).toEqual(["q", "a", "c"]);
    press("q");
    painted();
    draw(chat([question(), small("a", "beside"), small("b", "wrong")]));
    const fold = host.querySelector<HTMLElement>("[data-in-frame=q] .fold")!;
    fold.focus();
    act(() => fold.click());
    painted();
    expect(document.activeElement?.getAttribute("data-round")).toBe("q");
  });

  it("draws nothing where there is no box, and tells so", () => {
    const Tells = () => String(useFrame().hasBox);
    draw(chat([question(), createElement(Tells, { key: "t" })], null));
    expect(host.textContent).toBe("false");
    draw(chat([question(), createElement(Tells, { key: "t" })]));
    expect(host.textContent).toContain("true");
    expect(open()).toEqual(["q"]);
  });
});
