// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useAppZoom } from "../app-zoom";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Native = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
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

it("reads the window's zoom, sets a new one, and follows View-menu changes", async () => {
  let factor = 1.2;
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "app_zoom_set") factor = args!.factor as number;
    return cmd === "app_zoom_get" ? factor : undefined;
  });
  host.__ZEROS_NATIVE__ = { invoke };
  const state = mount();
  await act(async () => {});
  expect(state()[0]).toBe(120);
  act(() => state()[1](90));
  expect(state()[0]).toBe(90);
  expect(invoke).toHaveBeenCalledWith("app_zoom_set", { factor: 0.9 });
  factor = 1.3;
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  expect(state()[0]).toBe(130);
});
