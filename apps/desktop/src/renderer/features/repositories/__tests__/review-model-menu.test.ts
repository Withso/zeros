// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { modelsForAgent } from "../../agent/model-catalog";
import { ReviewModelMenu, reviewEffortLevels, reviewProviders, type ReviewChoice } from "../review-model-menu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const providers = reviewProviders({ claude: modelsForAgent("claude", null), codex: modelsForAgent("codex", null) });
const codexModel = providers[1]!.models[0]!.value;

function mount(value: ReviewChoice) {
  const onChange = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(ReviewModelMenu, { providers, value, disabled: false, onChange })));
  const trigger = host.querySelector<HTMLElement>("[aria-label='Review model']")!;
  const open = () => act(() => void trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const sub = (name: string) => {
    const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(el => el.textContent?.startsWith(name))!;
    act(() => void item.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  };
  const radio = (name: string) => [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find(el => el.textContent === name)!;
  return { trigger, onChange, open, sub, radio };
}

describe("review model menu", () => {
  it("offers Claude only efforts a running chat can take", () => {
    const levels = reviewEffortLevels("claude", "claude-opus-5-5");
    expect(levels.length).toBeGreaterThan(0);
    expect(levels).not.toContain("max");
    expect(levels).not.toContain("ultracode");
  });

  it("reads the choice in its trigger and starts a new model at the chat's effort without Fast", () => {
    const menu = mount({ model: codexModel, effort: "high", fast: false });
    expect(menu.trigger.textContent).toMatch(/High/);
    menu.open();
    menu.sub("Model");
    const other = providers[1]!.models[1]!;
    act(() => menu.radio(other.label).click());
    expect(menu.onChange).toHaveBeenCalledWith({ review: other.value, review_effort: null, review_fast: null });
  });

  it("saves an effort, and Agent default clears the model", () => {
    const menu = mount({ model: codexModel, effort: null, fast: false });
    menu.open();
    menu.sub("Effort");
    act(() => menu.radio("Low").click());
    expect(menu.onChange).toHaveBeenLastCalledWith({ review_effort: "low" });
    menu.open();
    menu.sub("Agent");
    act(() => menu.radio("Agent default").click());
    expect(menu.onChange).toHaveBeenLastCalledWith({ review: null, review_effort: null, review_fast: null });
  });
});
