// @vitest-environment jsdom
// A favorite chosen before the agents are known: the click waits for the answer instead of asking to sign in.
import { act, createElement, useEffect, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentModelMenu, type AgentModelSelection } from "../agent-model-menu";
import { addFavorite } from "../model-dock";
import { modelsForAgent } from "../model-catalog";

type Props = Parameters<typeof AgentModelMenu>[0];
const agent = (id: string, authenticated = true) => ({ id, name: id, version: "1", description: "", installed: true, authenticated }) as NonNullable<Props["agents"]>[number];
const ALL = [agent("claude"), agent("codex"), agent("cursor")];
const model = (id: string) => modelsForAgent(id, null)[0]!.value;
const start = { agentId: "claude", model: model("claude"), effort: "high", fast: false } as Props["value"];
let root: Root, chosen: string[], given: Partial<Props>, isOpen: boolean, after: ((set: (value: Props["value"]) => void, agents: Props["agents"]) => void) | null;

function Host(props: Partial<Props>) {
  const [open, setOpen] = useState(true), [value, setValue] = useState<Props["value"]>(props.value ?? null);
  isOpen = open;
  hostOpen = setOpen;
  // Create sets its default before paint; a new chat repairs its agent after it.
  useLayoutEffect(() => { if (props.agents && !value) setValue(start); }, [props.agents, value]);
  useEffect(() => { after?.(setValue, props.agents); }, [props.agents]);
  pill = value ? `${value.agentId}:${value.model}` : null;
  return createElement("div", { "data-composer-ask": "" }, createElement(AgentModelMenu, {
    agents: null, onConfigure: () => {}, dockShortcuts: true, ...props, value: props.value ?? value, open, onOpenChange: setOpen,
    onSelect: (next: AgentModelSelection) => { chosen.push(`${next.agentId}:${next.model}`); setValue({ agentId: next.agentId, model: next.model, effort: "high", fast: false }); },
    children: createElement("button", { type: "button" }, "Model"),
  }));
}
let hostOpen: (open: boolean) => void, pill: string | null;
const show = (change: Partial<Props> = {}) => act(async () => { given = { ...given, ...change }; root.render(createElement(Host, given)); });
const row = (id: string) => [...document.querySelectorAll<HTMLElement>("[data-model-favorite]")][["claude", "codex", "cursor"].indexOf(id)]!;
const click = (id: string) => act(async () => row(id).click());
const key = (digit: number) => act(async () => {
  document.querySelector<HTMLElement>("[data-composer-ask] button")!.focus();
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: String(digit), code: `Digit${digit}`, metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
});
const signIn = () => document.querySelector("[data-model-signin-card]")?.getAttribute("data-model-signin-card") ?? null;
const waiting = () => [...document.querySelectorAll("[data-model-favorite][data-pressed]")].map(item => [...document.querySelectorAll("[data-model-favorite]")].indexOf(item));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  for (const id of ["claude", "codex", "cursor"]) addFavorite({ agentId: id, model: model(id) });
  chosen = []; given = {}; after = null; pill = null;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await show();
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

it("keeps a click until the agents are known, then chooses that model", async () => {
  await click("codex");
  expect([chosen, signIn(), isOpen, waiting()]).toEqual([[], null, true, [1]]);
  await show({ agents: ALL });
  // After Create's own default, which comes with the same answer.
  expect([chosen, pill, signIn(), isOpen, waiting()]).toEqual([[`codex:${model("codex")}`], `codex:${model("codex")}`, null, false, []]);
});

it("chooses after a new chat's agent was repaired by the same answer", async () => {
  after = (set, agents) => { if (agents) set({ ...start!, agentId: "cursor", model: model("cursor") }); };
  await click("codex");
  await show({ agents: ALL });
  expect(pill).toBe(`codex:${model("codex")}`);
});

it("asks to sign in once the answer says that the agent is signed out", async () => {
  await click("codex");
  await show({ agents: [agent("claude"), agent("codex", false)] });
  expect([chosen, signIn(), isOpen]).toEqual([[], "codex", false]);
});

it("counts the last click only", async () => {
  await click("codex");
  await click("cursor");
  expect(waiting()).toEqual([2]);
  await show({ agents: ALL });
  expect(chosen).toEqual([`cursor:${model("cursor")}`]);
});

it.each([1, 2])("keeps ⌃⌘%i as well, with the menu closed", async digit => {
  await act(async () => hostOpen(false));
  await key(digit);
  expect([chosen, signIn()]).toEqual([[], null]);
  await show({ agents: ALL });
  const id = ["claude", "codex"][digit - 1]!;
  expect([chosen, signIn()]).toEqual([[`${id}:${model(id)}`], null]);
});

it("still shows a kept key in a menu that is opened afterwards", async () => {
  await act(async () => hostOpen(false));
  await key(2);
  await act(async () => hostOpen(true));
  expect(waiting()).toEqual([1]);
});

it.each<[string, () => unknown, Partial<Props>?]>([
  ["the menu closes", () => act(async () => hostOpen(false))],
  ["the menu closes with the answer", () => act(async () => { hostOpen(false); given = { ...given, agents: ALL }; root.render(createElement(Host, given)); })],
  ["the chat or its place changes", () => show({ place: "other" })],
  ["another place has its agents already", () => show({ place: "other", agents: ALL })],
  ["the chat is left", () => show({ dockShortcuts: false })],
  ["something else is chosen", () => show({ value: { ...start!, agentId: "cursor", model: model("cursor") } }), { value: start }],
])("forgets the click when %s", async (_, change, before) => {
  await show({ place: "here", ...before });
  await click("codex");
  expect(waiting()).toEqual([1]);
  await change();
  await show({ agents: ALL });
  expect([chosen, signIn()]).toEqual([[], null]);
});

it("reads again after a failed read, and waits for that answer", async () => {
  const onReadAgents = vi.fn();
  await show({ agentsFailed: true, onReadAgents });
  await click("codex");
  expect([onReadAgents.mock.calls.length, chosen, signIn(), waiting()]).toEqual([1, [], null, [1]]);
  await show({ agentsFailed: false, agents: ALL });
  expect(chosen).toEqual([`codex:${model("codex")}`]);
});

it("chooses another computer's model at once", async () => {
  await show({ offered: [{ id: "codex", name: "Codex", models: modelsForAgent("codex", null) }] });
  await act(async () => document.querySelector<HTMLElement>("[data-model-favorite]")!.click());
  expect([chosen, isOpen]).toEqual([[`codex:${model("codex")}`], false]);
});
