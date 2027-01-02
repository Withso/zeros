// @vitest-environment jsdom
// A run of steps as the chat draws it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/renderer/shared/ui/primitives/tooltip";
import type { EventStripeProps } from "../../../renderers/event-stripe";
import type { RendererContext } from "../../../renderers/types";
import { TurnDisclosureProvider } from "../../../turn-disclosures";
import type { AgentMessage, AgentToolMessage } from "../../../use-agent-session";
import { NextChat } from "../../next-chat";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
const { EventStripe } = await import("../../../renderers/event-stripe");

let count = 0;
const tool = (over: Partial<AgentToolMessage>): AgentToolMessage => {
  const id = `t${++count}`;
  return { kind: "tool", id, toolCallId: id, title: "Tool", toolKind: "other", status: "completed", createdAt: count * 1_000, updatedAt: count * 1_000, settledAt: count * 1_000, ...over };
};
const read = (path: string, over: Partial<AgentToolMessage> = {}) => tool({ toolKind: "read", title: `Reading ${path}`, rawInput: { file_path: path }, ...over });
const run = (command: string, over: Partial<AgentToolMessage> = {}) => tool({ toolKind: "execute", title: "Bash", rawInput: { command }, rawOutput: { exitCode: 0, output: "14 passed" }, ...over });
const WORKS = { status: "in_progress", settledAt: undefined, rawOutput: undefined } as const;

let box: HTMLElement, root: Root;
async function draw(events: AgentMessage[], over: Partial<EventStripeProps> = {}, next = true) {
  const live = over.live ?? false;
  const ctx = { attachmentImagesActive: false, isStreaming: live, pendingQuestionToolCallIds: new Set(), editBaselines: new Map(), subagentChildren: new Map() } as unknown as RendererContext;
  await act(async () => root.render(createElement(NextChat.Provider, { value: next }, createElement(TooltipProvider, null,
    createElement(TurnDisclosureProvider, { events, subagentChildren: new Map(), children: createElement(EventStripe, { events, ctx, live, groupKey: "turn", ...over }) })))));
}
const lines = () => [...box.querySelectorAll("[data-step]")].map((line) => line.querySelector("[data-list-row-disclosure], .text-reading")?.textContent);
const head = () => box.querySelector<HTMLElement>("[data-working-group]");
const click = (element: Element | null | undefined) => act(async () => (element as HTMLElement).click());

beforeEach(() => {
  count = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(() => { act(() => root.unmount()); box.remove(); vi.unstubAllGlobals(); });

describe("a run of steps", () => {
  it("is one line with its time, and a click shows the steps", async () => {
    await draw([read("a.ts"), run("pnpm test")]);
    expect(head()?.textContent).toBe("Worked for 1s");
    expect(lines()).toEqual([]);
    await click(head());
    expect(lines()).toEqual(["Read", "Ran"]);
  });
  it("says in red how many failed, also while it's folded", async () => {
    await draw([read("a.ts"), run("pnpm test", { status: "failed", rawOutput: { exitCode: 1, output: "no" } })]);
    expect(head()?.textContent).toContain("1 failed");
  });
  it("has no line above it when it's a single line", async () => {
    await draw([read("a.ts"), read("b.ts")]);
    expect(head()).toBeNull();
    expect(lines()).toEqual(["Read 2 files"]);
    await click(box.querySelector("[data-list-row-disclosure]"));
    expect(box.textContent).toContain("a.ts");
    expect(box.textContent).toContain("b.ts");
  });
  it("keeps a step in sight that waits for the person", async () => {
    const waits = run("rm -r dist", WORKS);
    const events = [read("a.ts"), waits], ctx = { attachmentImagesActive: false, isStreaming: true, pendingPermission: { request: { toolCall: { toolCallId: waits.toolCallId } } }, pendingQuestionToolCallIds: new Set(), editBaselines: new Map(), subagentChildren: new Map() } as unknown as RendererContext;
    await draw(events, { live: true, tail: true, ctx });
    expect(lines()).toEqual(["Running"]);
  });
});

describe("while the agent works", () => {
  it("leaves a single step to the last line", async () => {
    const one = run("pnpm test", WORKS);
    await draw([one], { live: true, tail: true, loaderEventId: one.id });
    expect(box.textContent).toBe("");
  });
  it("says in one line of several steps that it works", async () => {
    await draw([read("a.ts"), read("b.ts")], { live: true, tail: true, now: true });
    expect(lines()).toEqual(["Reading 2 files"]);
    expect(box.querySelector("[data-step]")?.getAttribute("data-step")).toBe("works");
  });
  it("stops turning when the turn ends under a step that never did", async () => {
    const events = [run("pnpm test", WORKS)];
    await draw(events, { live: true, tail: true });
    expect(lines()).toEqual(["Running"]);
    await draw(events, { live: false });
    expect(lines()).toEqual(["Ran"]);
  });
});

it("is today's with the switch off", async () => {
  await draw([read("a.ts"), run("pnpm test")], {}, false);
  expect(box.querySelector("[data-steps], [data-step]")).toBeNull();
  expect(head()).not.toBeNull();
});
