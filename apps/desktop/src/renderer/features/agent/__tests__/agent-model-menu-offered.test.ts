// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { RemoteAgentModel, RemoteAgentRow } from "@zeros/protocol/remote-agents";
import { offeredAgents } from "../../remote-hosts/offered-agents";
import { AgentModelMenu } from "../agent-model-menu";
import { MODEL_DOCK_KEY } from "../model-dock";
import { getModelPreference, setModelPreference } from "../model-preferences";
import { setSetting } from "../../../platform/settings";

const favorites = vi.hoisted(() => ({ entries: [] as { agentId: string; model: string }[] }));
vi.mock("../model-dock", async original => ({ ...await original<object>(), useFavorites: () => favorites }));

const agent = (provider: RemoteAgentRow["provider"], models: RemoteAgentModel[], signIn = "signed-in" as RemoteAgentRow["signIn"]): RemoteAgentRow =>
  ({ provider, installed: null, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn, allowed: true, unavailable: [], models });
const OPUS: RemoteAgentModel = { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high"], speeds: ["fast"] };
const HAIKU: RemoteAgentModel = { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" };
const SOL: RemoteAgentModel = { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", efforts: ["low", "high"], speeds: ["fast", "ultrafast"] };
const GROK: RemoteAgentModel = { id: "grok-4.7", name: "Grok 4.7", efforts: ["high"] };
const MINE = [{ agentId: "cursor", model: "grok-4.7" }, { agentId: "claude", model: "claude-opus-5-5[1m]" }, { agentId: "claude", model: "claude-fable-5-2[1m]" }, { agentId: "codex", model: "gpt-6.2-sol" }];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  localStorage.clear();
  setSetting(MODEL_DOCK_KEY, null);
  favorites.entries = MINE;
});

type Value = Parameters<typeof AgentModelMenu>[0]["value"];
function open(rows: RemoteAgentRow[], value: Value) {
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent), onSelect = vi.fn(), onConfigure = vi.fn();
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  act(() => root.render(createElement("div", { "data-composer-ask": "" }, createElement(AgentModelMenu, {
    offered: offeredAgents(rows), value, open: true, onOpenChange: () => {}, onSelect, onConfigure, dockShortcuts: true, children: createElement("button", { type: "button" }, "Model"),
  }))));
  const press = (key: string, on: Partial<KeyboardEventInit> = {}) => act(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...on })); });
  const shown = () => [...document.querySelectorAll<HTMLElement>("[data-model-key]")].map(row => [row.dataset.modelKey, row.querySelector("[data-model-metadata]")?.textContent ?? "", row.getAttribute("aria-current") === "true"]);
  return { onSelect, onConfigure, press, shown, options: () => document.querySelector("[data-model-options]"), keys: () => document.querySelector("[data-model-picker-footer]")!.querySelector("[aria-label^='Control Command']")?.textContent ?? null };
}
const CLAUDE: Value = { agentId: "claude", model: "claude-opus-5-5", effort: "low", fast: true, speed: "fast" };

it("opens on the person's own favorites that the computer offers, with each one's effort and speed", () => {
  setModelPreference("codex", "gpt-6.2-sol", { effort: "high", speed: "ultrafast" });
  const menu = open([agent("claude", [OPUS, HAIKU]), agent("codex", [SOL]), agent("cursor", [GROK], "signed-out")], CLAUDE);
  // Grok's agent isn't signed in there, and Fable isn't offered.
  expect(menu.shown()).toEqual([["claude:", "", false], ["claude:claude-opus-5-5", "Low Fast", true], ["codex:gpt-6.2-sol", "High Ultrafast", false]]);
  // The right arrow leads to all that each agent has there.
  menu.press("ArrowRight");
  expect(menu.shown().map(([key]) => key)).toEqual(["claude:", "claude:claude-opus-5-5", "claude:claude-haiku-4-5"]);
  menu.press("ArrowRight");
  expect(menu.shown().map(([key]) => key)).toEqual(["codex:", "codex:gpt-6.2-sol"]);
});

it("keeps each favorite's key, whichever the computer offers", () => {
  const menu = open([agent("claude", [OPUS]), agent("codex", [SOL])], CLAUDE);
  const at = (digit: number) => menu.press(String(digit), { metaKey: true, ctrlKey: true, code: `Digit${digit}` });
  for (const digit of [1, 2, 3, 4]) at(digit);
  expect(menu.onSelect.mock.calls.map(([{ agentId, model }]) => [agentId, model])).toEqual([["claude", "claude-opus-5-5"], ["codex", "gpt-6.2-sol"]]);
  // The keys in the footer are a range. With a gap in it they would name a wrong one.
  expect(menu.keys()).toBeNull();
});

it("sets effort and Fast for the chat, and remembers them for that model here", () => {
  const menu = open([agent("claude", [OPUS, HAIKU])], CLAUDE);
  expect(menu.keys()).toBe("⌃⌘2");
  expect(menu.options()!.textContent).toContain("Effort⇧⌘/Low");
  act(() => document.querySelector<HTMLElement>("[data-model-fast-switch]")!.click());
  expect(menu.onConfigure.mock.lastCall![1]).toEqual({ fast: false, speed: "off" });
  menu.press("/", { metaKey: true, shiftKey: true, code: "Slash" });
  expect(menu.onConfigure.mock.lastCall![1]).toEqual({ effort: "medium" });
  // Under this app's own name for it, so that a chat here has it too.
  expect(getModelPreference("claude", "claude-opus-5-5[1m]")).toMatchObject({ effort: "medium", speed: "off" });
  expect(getModelPreference("claude", "claude-opus-5-5")).toBeNull();
});

it("says that an effort is the agent's own where nobody chose one", () => {
  const menu = open([agent("claude", [OPUS])], { ...CLAUDE!, effort: null, fast: false, speed: "off" });
  expect(menu.shown()).toContainEqual(["claude:claude-opus-5-5", "", true]);
  expect(menu.options()!.textContent).toContain("Effort⇧⌘/Default");
  menu.press("/", { metaKey: true, shiftKey: true, code: "Slash" });
  expect(menu.onConfigure.mock.lastCall![1]).toEqual({ effort: "low" });
});

it("offers nothing to set for the default model, and for any model of an earlier computer", () => {
  expect(open([agent("claude", [OPUS])], { agentId: "claude", model: "", effort: null, fast: false }).options()).toBeNull();
  const before = open([agent("claude", [{ id: OPUS.id, name: OPUS.name }])], { ...CLAUDE!, effort: null, fast: false, speed: "off" });
  expect(before.shown()).toContainEqual(["claude:claude-opus-5-5", "", true]);
});

it("shows a model that the computer has no more by its id, never by the name of another", () => {
  // "haiku" is a short word for one of this app's models. What it is there, nobody here knows.
  const menu = open([agent("claude", [OPUS])], { agentId: "claude", model: "haiku", effort: null, fast: false });
  expect([menu.shown(), menu.options()]).toEqual([[["claude:", "", false], ["claude:claude-opus-5-5", "Medium", false], ["claude:haiku", "", true]], null]);
  expect(document.querySelector('[data-model-key="claude:haiku"] [data-model-name]')!.textContent).toBe("haiku");
});

it("shows all that the computer has where it has none of the favorites", () => {
  const menu = open([agent("claude", [HAIKU]), agent("codex", [{ id: "gpt-6-luna", name: "GPT-6 Luna", efforts: ["low"] }])], { agentId: "claude", model: "", effort: null, fast: false });
  const all = ["claude:", "claude:claude-haiku-4-5", "codex:", "codex:gpt-6-luna"];
  expect(menu.shown().map(([key]) => key)).toEqual(all);
  menu.press("ArrowRight");
  expect(menu.shown().map(([key]) => key)).toEqual(all);
  expect(document.querySelector("[data-model-picker-footer]")).toBeNull();
});
