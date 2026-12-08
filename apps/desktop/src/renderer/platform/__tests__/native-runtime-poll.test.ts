// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.useRealTimers(); vi.resetModules(); });

async function mountNativeRuntime() {
  const { useNativeRuntime } = await import("../runtime");
  const seen: boolean[] = [];
  const Probe = () => { seen.push(useNativeRuntime().ready); return null; };
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => { root.render(createElement(Probe)); });
  return { seen, unmount: () => act(async () => { root.unmount(); }) };
}

it("stops the shared ready poll once its last subscriber unmounts, before its deadline", async () => {
  vi.useFakeTimers();
  const first = await mountNativeRuntime();
  expect(vi.getTimerCount()).toBe(1);
  await first.unmount();
  // A poll left running past teardown calls window.clearInterval on a destroyed environment.
  expect(vi.getTimerCount()).toBe(0);
});

it("still catches a late preload for a mounted subscriber", async () => {
  vi.useFakeTimers();
  const probe = await mountNativeRuntime();
  expect(probe.seen.at(-1)).toBe(false);
  (window as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__ = {};
  try {
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(probe.seen.at(-1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    delete (window as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__;
    await probe.unmount();
  }
});
