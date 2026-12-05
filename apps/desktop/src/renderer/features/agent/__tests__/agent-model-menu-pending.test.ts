// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { AgentModelMenu } from "../agent-model-menu";

let unmount: (() => void) | null = null;
afterEach(() => { act(() => unmount?.()); unmount = null; document.body.innerHTML = ""; });

function openMenu(agentsPending: boolean): string {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(createElement(AgentModelMenu, {
    agents: null, agentsPending, value: null, open: true,
    onOpenChange: () => {}, onSelect: () => {}, onConfigure: () => {},
    children: createElement("button", { type: "button" }, "Model"),
  })));
  unmount = () => root.unmount();
  return document.body.textContent ?? "";
}

// Regression (B11): a cloud workspace whose agents had not answered yet (still waking) said it had none.
it("says a waking workspace's agents are coming instead of claiming there are none", () => {
  const text = openMenu(true);
  expect(text).toContain("Agents appear when the workspace is ready.");
  expect(text).not.toContain("No connected agents.");
  expect(document.querySelector("[role=status]")?.textContent).toBe("Agents appear when the workspace is ready.");
});

it("still says there are no connected agents once the registry has answered empty", () => {
  expect(openMenu(false)).toContain("No connected agents.");
});
