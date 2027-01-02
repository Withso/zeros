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
const put = (...pieces: FramePiece[]) => pieces.map((each) => ({ put: each }));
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

  it("keeps open what waits for an answer, whatever comes meanwhile", () => {
    const both = put(question, permission);
    expect(names(...both)).toEqual(["question", ["permission"]]);
    expect(names(...both, { take: "question" })).toEqual(["permission", []]);
    expect(names(...both, { fold: "question" })).toEqual(["permission", ["question"]]);
    expect(names(...both, { open: "permission" })).toEqual(["permission", ["question"]]);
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
  });

  it("opens the list of what goes on beside the chat only when asked, holds it, and brings the question back after it", () => {
    expect(names(...put(agents))).toEqual([null, ["agents"]]);
    const list = [...put(agents, question), { open: "agents" }];
    expect(names(...list)).toEqual(["agents", ["question", "agents"]]);
    expect(names(...list, ...put(permission))).toEqual(["agents", ["question", "permission", "agents"]]);
    expect(names(...list, ...put(permission), { fold: "agents" })).toEqual(["question", ["permission", "agents"]]);
    expect(names(...list, { fold: "agents" }, { fold: "question" })).toEqual([null, ["question", "agents"]]);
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

  function Field({ fold }: { fold: () => void }) {
    const [text, setText] = useState("");
    return createElement("div", null, createElement("output", null, text), createElement("button", { className: "write", onClick: () => setText("half") }), createElement("button", { className: "fold", onClick: fold }));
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

  it("draws nothing where there is no box, and tells so", () => {
    const Tells = () => String(useFrame().hasBox);
    draw(chat([question(), createElement(Tells, { key: "t" })], null));
    expect(host.textContent).toBe("false");
    draw(chat([question(), createElement(Tells, { key: "t" })]));
    expect(host.textContent).toContain("true");
    expect(open()).toEqual(["q"]);
  });
});
