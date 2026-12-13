// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CloudComputerSourcePicker } from "../cloud-computer-source";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

vi.mock("../../../state/use-recovering-read", () => ({
  useRecoveringRead: () => ({ loading: false, refreshing: false, error: null, refresh: () => {}, data: [] }),
}));

const repository = { id: "example/repo", owner: "example", name: "repo", defaultBranch: "main" };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function render(props: { openRequestId: number | null; disabled?: boolean; onOpenRequestHandled: () => void }) {
  act(() => root.render(createElement(TooltipProvider, null, createElement(CloudComputerSourcePicker, {
    readKey: "source", repository, defaultBranch: "main", value: null, onChange: () => {},
    active: true, disabled: false, ...props,
  }))));
}
const picker = () => document.querySelector('[aria-label="Create from source"][role="dialog"]');

it("opens the cloud source picker once per Create-from request", () => {
  const handled = vi.fn();
  render({ openRequestId: null, onOpenRequestHandled: handled });
  expect(picker()).toBeNull();
  render({ openRequestId: 1, onOpenRequestHandled: handled });
  expect(handled).toHaveBeenCalledOnce();
  expect(picker()).not.toBeNull();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Search sources");
  expect(document.querySelector('[role="tab"][data-state="active"]')?.textContent).toContain("Branches");
});

it("settles a request without opening while the picker is disabled", () => {
  const handled = vi.fn();
  render({ openRequestId: 2, disabled: true, onOpenRequestHandled: handled });
  expect(handled).toHaveBeenCalledOnce();
  expect(picker()).toBeNull();
});
