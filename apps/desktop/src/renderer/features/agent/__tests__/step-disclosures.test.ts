// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import type { RendererContext } from "../renderers/types";
import { TurnDisclosureProvider } from "../turn-disclosures";
import {
  createStepDisclosures,
  isToggleStepsShortcut,
  setActiveChatSteps,
  StepDisclosuresContext,
  toggleActiveChatSteps,
  type StepDisclosures,
} from "../step-disclosures";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("dompurify", () => ({ default: { addHook: vi.fn(), sanitize: (value: string) => value } }));
const setting = vi.hoisted(() => ({ showAllSteps: false }));
vi.mock("../../settings/show-all-steps", () => ({ useShowAllSteps: () => setting.showAllSteps }));
const { EventStripe } = await import("../renderers/event-stripe");

const tool = (id: string): AgentToolMessage => ({
  kind: "tool", id, toolCallId: id, title: "Bash", toolKind: "execute", status: "completed",
  rawInput: { command: `run ${id}` }, rawOutput: { exitCode: 0, output: "ok" },
  createdAt: 10, updatedAt: 20, settledAt: 20,
});
const thought = (id: string): AgentMessage =>
  ({ kind: "text", role: "thought", id, text: "Reading the rules first.", createdAt: 15 }) as AgentMessage;
const ctx = {
  attachmentImagesActive: false,
  pendingQuestionToolCallIds: new Set(),
  editBaselines: new Map(),
  subagentChildren: new Map(),
} as unknown as RendererContext;

/** One provider per turn, as TranscriptTurn renders them, under one chat. */
function chat(steps: StepDisclosures | null, turns: AgentMessage[][]): ReactNode {
  const body = turns.map((events) => createElement(TurnDisclosureProvider, {
    key: events[0].id, events, subagentChildren: new Map(),
    children: createElement(EventStripe, { events, ctx, live: false, groupKey: events[0].id }),
  }));
  return steps ? createElement(StepDisclosuresContext.Provider, { value: steps }, body) : body;
}

const groups = () => [...document.querySelectorAll("[data-working-group]")]
  .map((header) => header.getAttribute("aria-expanded"));
const thoughtOpen = (container: HTMLElement) => !!container.textContent?.includes("Reading the rules first.") &&
  [...container.querySelectorAll("[aria-expanded]")].some((row) =>
    !row.hasAttribute("data-working-group") && row.getAttribute("aria-expanded") === "true");

describe("open or fold every step", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setting.showAllSteps = false;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("opens every work group and Thinking row in the chat, then folds them", () => {
    const steps = createStepDisclosures();
    const first = [tool("a"), thought("t"), tool("b")];
    const second = [tool("c"), tool("d")];
    act(() => root.render(chat(steps, [first, second])));
    expect(groups()).toEqual(["false", "false"]);

    act(() => void steps.toggle());
    expect(groups()).toEqual(["true", "true"]);
    expect(thoughtOpen(container)).toBe(true);

    act(() => void steps.toggle());
    expect(groups()).toEqual(["false", "false"]);
  });

  it("opens all when only some are open, and leaves later groups on the normal rule", () => {
    const steps = createStepDisclosures();
    const first = [tool("a"), tool("b")];
    const second = [tool("c"), tool("d")];
    act(() => root.render(chat(steps, [first, second])));
    act(() => (container.querySelector("[data-working-group]") as HTMLElement).click());
    expect(groups()).toEqual(["true", "false"]);

    act(() => void steps.toggle());
    expect(groups()).toEqual(["true", "true"]);

    act(() => root.render(chat(steps, [first, second, [tool("e"), tool("f")]])));
    expect(groups()).toEqual(["true", "true", "false"]);
  });

  it("does not reach another chat's steps", () => {
    const mine = createStepDisclosures();
    const other = createStepDisclosures();
    act(() => root.render(chat(other, [[tool("a"), tool("b")]])));
    expect(mine.toggle()).toBe(false);
    expect(groups()).toEqual(["false"]);
  });

  it("starts groups open with Show all steps, and a click still folds one", () => {
    setting.showAllSteps = true;
    act(() => root.render(chat(null, [[tool("a"), tool("b")], [tool("c"), tool("d")]])));
    expect(groups()).toEqual(["true", "true"]);
    act(() => (container.querySelector("[data-working-group]") as HTMLElement).click());
    expect(groups()).toEqual(["false", "true"]);
  });

  it("lets the palette toggle only the active chat", () => {
    const steps = createStepDisclosures();
    act(() => root.render(chat(steps, [[tool("a"), tool("b")]])));
    expect(toggleActiveChatSteps()).toBe(false);
    const release = setActiveChatSteps(steps);
    act(() => void toggleActiveChatSteps());
    expect(groups()).toEqual(["true"]);
    release();
    expect(toggleActiveChatSteps()).toBe(false);
  });

  it("binds Control-O alone", () => {
    const key = { key: "o", code: "KeyO", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, isComposing: false };
    expect(isToggleStepsShortcut(key)).toBe(true);
    expect(isToggleStepsShortcut({ ...key, metaKey: true })).toBe(false);
    expect(isToggleStepsShortcut({ ...key, ctrlKey: false, metaKey: true })).toBe(false);
    expect(isToggleStepsShortcut({ ...key, shiftKey: true })).toBe(false);
    expect(isToggleStepsShortcut({ ...key, key: "p", code: "KeyP" })).toBe(false);
  });
});
