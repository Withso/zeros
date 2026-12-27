// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useAppZoom } from "../app-zoom";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Native = {
  getZoomFactor: () => number;
  on: (name: string, update: (factor: number) => void) => () => void;
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
};
const host = window as unknown as { __ZEROS_NATIVE__?: Native };
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; delete host.__ZEROS_NATIVE__; });

function mount() {
  let state: ReturnType<typeof useAppZoom> = [null, () => {}];
  function Probe() { state = useAppZoom(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root!.render(createElement(Probe)));
  return () => state;
}

it("stays hidden outside the Mac app", () => {
  expect(mount()()[0]).toBeNull();
});

it("sets the slider zoom and follows View-menu changes without a resize", () => {
  const invoke = vi.fn(async () => {});
  let notify: (factor: number) => void;
  host.__ZEROS_NATIVE__ = {
    invoke,
    getZoomFactor: () => 1.2,
    on(name, update) {
      expect(name).toBe("app-zoom-changed");
      notify = update;
      return () => {};
    },
  };
  const state = mount();
  expect(state()[0]).toBe(120);
  act(() => state()[1](90));
  expect(state()[0]).toBe(90);
  expect(invoke).toHaveBeenCalledWith("app_zoom_set", { factor: 0.9 });
  act(() => notify(1.3));
  expect(state()[0]).toBe(130);
});
