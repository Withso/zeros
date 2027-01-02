// @vitest-environment jsdom
import { act, createElement, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { arrange, type FramePiece } from "../frame-order";
import { FrameHost, FrameProvider, InFrame, useFrame } from "../in-frame";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// jsdom has neither.
const frames: (() => void)[] = [];
Object.assign(globalThis, { CSS: { escape: (text: string) => text }, requestAnimationFrame: (run: () => void) => frames.push(run) });
const painted = () => { for (const run of frames.splice(0)) run(); };

const piece = (id: string, rank: FramePiece["rank"], needsYou = false): FramePiece => ({ id, rank, button: { say: id, needsYou } });
const none = new Set<string>();
const names = ({ open, buttons }: ReturnType<typeof arrange>) => [open?.id ?? null, buttons.map((each) => each.id)];

describe("what stands above the box", () => {
  const waiting = piece("waiting", "waiting"), agents = piece("agents", "beside"), wrong = piece("wrong", "wrong"), question = piece("question", "question", true), permission = piece("permission", "permission", true);

  it("opens the first in line, and makes all others small buttons, the ones that need somebody first", () => {
    expect(names(arrange([], none, null))).toEqual([null, []]);
    expect(names(arrange([waiting], none, null))).toEqual(["waiting", []]);
    expect(names(arrange([waiting, agents, wrong, question, permission], none, null))).toEqual(["permission", ["question", "agents", "wrong", "waiting"]]);
  });

  it("opens what goes on beside the chat only when asked, and brings the question back after it", () => {
    expect(names(arrange([agents], none, null))).toEqual([null, ["agents"]]);
    expect(names(arrange([agents, question], none, "agents"))).toEqual(["agents", ["question", "agents"]]);
    expect(names(arrange([agents, question], none, null))).toEqual(["question", ["agents"]]);
    expect(names(arrange([agents, question], new Set(["question"]), null))).toEqual([null, ["question", "agents"]]);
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
  const chat = (pieces: ReactNode, box: { isWriting?: () => boolean } | null = {}) =>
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

  it("draws nothing where there is no box, and tells so", () => {
    const Tells = () => String(useFrame().hasBox);
    draw(chat([question(), createElement(Tells, { key: "t" })], null));
    expect(host.textContent).toBe("false");
    draw(chat([question(), createElement(Tells, { key: "t" })]));
    expect(host.textContent).toContain("true");
    expect(open()).toEqual(["q"]);
  });
});
