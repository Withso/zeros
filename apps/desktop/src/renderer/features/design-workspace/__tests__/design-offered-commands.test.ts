// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { offeredDesignCommands, useOfferedDesignCommands } from "../state/design-offered-commands";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const flip = vi.fn();
let root: Root, selected: string, ready: boolean;
function Part({ name }: { name: string }) {
  useOfferedDesignCommands(true, () => [{ id: "flip", label: "Flip", run: () => flip(name) }], () => ready);
  return null;
}
const show = (name: string | null) => act(() => root.render(name && createElement(Part, { key: name, name })));
const choose = () => offeredDesignCommands(() => selected)[0]!.run();

beforeEach(() => {
  vi.useFakeTimers();
  flip.mockReset();
  root = createRoot(document.createElement("div"));
  selected = "frame";
  ready = true;
  show("frame");
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it("runs at once in a part that shows what is selected", () => {
  choose();
  expect(flip).toHaveBeenCalledExactlyOnceWith("frame");
});

it("waits for the part to show the new selection, and runs once", async () => {
  selected = "layer";
  ready = false;
  choose();
  await vi.advanceTimersByTimeAsync(200);
  show(null);
  await vi.advanceTimersByTimeAsync(200);
  expect(flip).not.toHaveBeenCalled();
  show("layer");
  ready = true;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(flip).toHaveBeenCalledExactlyOnceWith("layer");
});

it("leaves a layer alone that was selected afterwards, and gives up in the end", async () => {
  ready = false;
  choose();
  selected = "another";
  await vi.advanceTimersByTimeAsync(100);
  ready = true;
  await vi.advanceTimersByTimeAsync(5_000);
  ready = false;
  choose();
  await vi.advanceTimersByTimeAsync(5_000);
  ready = true;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(flip).not.toHaveBeenCalled();
});
