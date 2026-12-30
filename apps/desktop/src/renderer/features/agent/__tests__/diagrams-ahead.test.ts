// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DiagramLook } from "../../../shared/visualize/diagrams";
import type { Turn } from "../turn-grouping";
import type { AgentMessage } from "../use-agent-session";

const asked = vi.hoisted(() => ({
  wishes: [] as [string, string, number][], cancelled: [] as string[], known: new Map<string, object | null>(), listeners: new Set<() => void>(),
}));
vi.mock("../../../shared/visualize/diagrams", async (original) => ({
  ...await original<object>(),
  subscribeDiagrams: (listener: () => void) => { asked.listeners.add(listener); return () => asked.listeners.delete(listener); },
  knownDiagram: (code: string) => asked.known.get(code),
  prepareDiagram: (code: string, look: DiagramLook, distance: number) => {
    asked.wishes.push([look.key, code, distance]);
    return () => asked.cancelled.push(code);
  },
}));
vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
const { TurnContainer } = await import("../turn-container");

const CODE = "flowchart TD\n  A --> B";
const say = (text: string, role = "agent") => ({ kind: "text", role, id: text, text }) as AgentMessage;
const turn = (...events: AgentMessage[]) => ({ userPrompt: null, recordedTurnId: null, recordedStartedAt: 0, isSteer: false, events, providerEvents: events }) as Turn;
let host: HTMLElement;
let root: Root;
let views: { callback: IntersectionObserverCallback; margin: number }[];

const render = (props: { turn: Turn; surfaceActive?: boolean; initialContent?: boolean }) => act(async () => root.render(
  createElement(TurnContainer, { isActive: false, deferContent: true, scrollRoot: host, ...props, children: () => createElement("p", null, "content") })));
/** The turn is `top` px below the start of a view of 768 px, 240 px high. */
const at = (top: number) => act(async () => {
  for (const { callback, margin } of [...views]) {
    const boundingClientRect = { top, bottom: top + 240 } as DOMRect;
    const isIntersecting = top < window.innerHeight + margin && top + 240 > -margin;
    callback([{ isIntersecting, boundingClientRect } as IntersectionObserverEntry], {} as IntersectionObserver);
  }
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  views = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback, private options: IntersectionObserverInit) {}
    observe() { views.push({ callback: this.callback, margin: parseInt(this.options.rootMargin ?? "0") }); }
    disconnect() { views = views.filter(({ callback }) => callback !== this.callback); }
  });
  asked.wishes = [];
  asked.cancelled = [];
  asked.known.clear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("asks for the diagrams of a turn long before the turn enters the page", async () => {
  await render({ turn: turn(say("Look:\n\n```mermaid\n" + CODE + "\n```\n\nAnd\n\n~~~Mermaid\npie\n~~~\n\n```ts\nconst a = 1;\n```")) });
  await at(-30_000);
  expect(asked.wishes).toEqual([]);
  await at(-9_240);
  expect(host.textContent).toBe("");
  expect(asked.wishes).toEqual([["dark", CODE, 9_000], ["dark", "pie", 9_000]]);
  // It enters: its blocks ask by themselves.
  await at(-400);
  expect(host.textContent).toBe("content");
  expect(asked.cancelled).toEqual([CODE, "pie"]);
});

it("keeps the room of the drawings while the turn is not in the page", async () => {
  await render({ turn: turn(say("```mermaid\n" + CODE + "\n```\n\n```mermaid\npie\n```\n\n```mermaid\nwrong\n```")) });
  const box = host.querySelector<HTMLElement>("[data-turn-key]")!;
  Object.defineProperty(box, "clientWidth", { value: 832 });
  await at(-3_000);
  expect(box.style.containIntrinsicSize ?? "").toBe("");
  await act(async () => {
    asked.known.set(CODE, { width: 300, height: 200 }).set("pie", { width: 1_600, height: 400 }).set("wrong", null);
    asked.listeners.forEach((listener) => listener());
  });
  // 200 px, and 200 px for one that is twice as wide as the chat, each with 73 px around it.
  expect(box.style.containIntrinsicSize).toBe("auto 0px auto 786px");
  // It stays when the turn enters: until it is laid out, this is its height.
  await at(-100);
  expect(host.textContent).toBe("content");
  expect(box.style.containIntrinsicSize).toBe("auto 0px auto 786px");
});

it("asks for nothing in a hidden chat, for a turn in the page, or without a diagram that can be drawn", async () => {
  const drawn = turn(say("```mermaid\n" + CODE + "\n```"));
  await render({ turn: drawn, surfaceActive: false });
  await at(-1_000);
  await render({ turn: drawn, initialContent: true });
  await at(-1_000);
  await act(async () => root.unmount());
  root = createRoot(host);
  await render({ turn: turn(say("A mermaid diagram."), say("```mermaid\n \n```"), say("```mermaid\n" + CODE + "\n```", "user")) });
  await at(-1_000);
  expect(asked.wishes).toEqual([]);
});

it("stops asking when the turn is far away again", async () => {
  await render({ turn: turn(say("```mermaid\n" + CODE + "\n```")) });
  await at(-3_000);
  await at(-30_000);
  expect(asked.cancelled).toEqual([CODE]);
});
