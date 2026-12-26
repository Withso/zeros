// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AgentModelMenu } from "../agent-model-menu";
import { setFavoriteModel } from "../model-favorites";
import { addFavorite } from "../model-dock";
import { getAgentsSnapshot, loadAgents } from "../agents-cache";

let unmount: (() => void) | null = null;
afterEach(() => { act(() => unmount?.()); unmount = null; document.body.innerHTML = ""; });

type Given = Partial<Parameters<typeof AgentModelMenu>[0]>;
function openMenu(given: Given): string {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(createElement(AgentModelMenu, {
    agents: null, value: null, open: true, ...given,
    onOpenChange: () => {}, onSelect: () => {}, onConfigure: () => {},
    children: createElement("button", { type: "button" }, "Model"),
  })));
  unmount = () => root.unmount();
  return document.body.textContent ?? "";
}

// Regression (B11): a cloud workspace whose agents had not answered yet (still waking) said it had none.
it("says a waking workspace's agents are coming instead of claiming there are none", () => {
  const text = openMenu({ agentsPending: true });
  expect(text).toContain("Agents appear when the workspace is ready.");
  expect(text).not.toContain("No connected agents.");
  expect(document.querySelector("[role=status]")?.textContent).toBe("Agents appear when the workspace is ready.");
});

it("still says there are no connected agents once the registry has answered empty", () => {
  expect(openMenu({ agents: [] })).toContain("No connected agents.");
  expect(document.querySelector("[aria-busy]")).toBeNull();
});

// Regression: Create said there were no agents while the first list was still on its way.
it("shows quiet bars and no sentence while the agents are not known yet", () => {
  const text = openMenu({});
  expect(text).not.toMatch(/agents|Couldn’t/i);
  expect(document.querySelector("[data-model-picker-panel] [aria-busy=true]")?.children.length).toBe(4);
  // Effort and Fast come with the models, so their place is kept as well.
  expect(document.querySelector("[data-model-options-waiting]")?.children.length).toBe(2);
});

it("says that the agents couldn’t be loaded, instead of waiting for ever or claiming there are none", () => {
  const text = openMenu({ agentsFailed: true });
  expect(text).toContain("Couldn’t load agents.");
  expect(text).not.toContain("No connected agents.");
  expect(document.querySelector("[aria-busy], [data-model-options-waiting]")).toBeNull();
});

it("tells this Mac's failed first read from an empty answer", async () => {
  await loadAgents(() => Promise.reject(new Error("engine unreachable"))).catch(() => {});
  const failed = openMenu({ agents: getAgentsSnapshot() });
  expect(failed).toContain("Couldn’t load agents.");
  act(() => unmount?.());
  await loadAgents(async () => []);
  expect(openMenu({ agents: getAgentsSnapshot() })).toContain("No connected agents.");
});

it("keeps the place of Effort and Fast until the list comes, so the models above don't move", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  unmount = () => root.unmount();
  const model = "claude-opus-5-5[1m]", claude = { id: "claude", name: "Claude Code", version: "1", description: "", installed: true, authenticated: true };
  const show = (agents: typeof claude[] | null, value: object | null) => act(() => root.render(createElement(AgentModelMenu, {
    agents: agents as never, value: value as never, open: true, onOpenChange: () => {}, onSelect: () => {}, onConfigure: () => {}, children: createElement("button", { type: "button" }, "Model"),
  })));
  setFavoriteModel("claude", model);
  addFavorite({ agentId: "claude", model });
  const waiting = () => document.querySelector("[data-model-options-waiting]"), rows = () => document.querySelector("[data-model-options]")?.children.length;
  show(null, null);
  expect([waiting()?.children.length, waiting()?.getAttribute("aria-hidden"), rows()]).toEqual([2, "true", undefined]);
  show([claude], { agentId: "claude", model, effort: "high", fast: false });
  expect([waiting(), rows()]).toEqual([null, 2]);
  // An empty answer is an answer.
  show([], null);
  expect(waiting()).toBeNull();
});

it("doesn't say that no model matches a search before the models are known", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  addFavorite({ agentId: "claude", model: "claude-opus-5-5[1m]" });
  openMenu({});
  const input = document.querySelector("input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "opus");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.body.textContent).not.toContain("No models match");
  expect(document.querySelector("[aria-busy=true]")).not.toBeNull();
});

it.each([false, true])("offers another computer's agents, and to edit them only to someone who may: %s", mayManage => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  const root = createRoot(document.body.appendChild(document.createElement("div"))), manage = vi.fn(), openChange = vi.fn();
  unmount = () => root.unmount();
  act(() => root.render(createElement(AgentModelMenu, {
    offered: [{ id: "claude", name: "Claude", reason: "Not signed in there", models: [{ value: "", label: "Default model" }] }], value: null, open: true,
    onOpenChange: openChange, onSelect: () => {}, onConfigure: () => {}, ...(mayManage && { onManageOffered: manage }), children: createElement("button", { type: "button" }, "Model"),
  })));
  const edit = [...document.querySelectorAll("button")].find(button => button.textContent === "Edit");
  expect(!!edit).toBe(mayManage);
  act(() => edit?.click());
  expect([manage.mock.calls.length, openChange.mock.calls]).toEqual(mayManage ? [1, [[false]]] : [0, []]);
});
