// The native window background (what shows on resize and at window edges)
// must follow every paint, generated themes included. Only the shipped
// palette may be saved for the next launch's first frame, because a
// generated theme is session-only.

import { beforeEach, describe, expect, it, vi } from "vitest";

// check:ui ignore-next -- test inputs: native window colours, not UI colour.
const [SHIPPED, TINTED_LIGHT, TINTED_DARK] = ["#141414", "#fbfcff", "#12141a"];
const nativeInvoke = vi.fn(async () => undefined);
let bg1 = SHIPPED;

vi.mock("../../../platform/runtime", () => ({
  isElectron: () => true,
  nativeInvoke: (...args: unknown[]) => nativeInvoke(...(args as [])),
}));
vi.mock("../resolve-tokens", () => ({
  resolveTokenValue: (name: string) => (name === "--bg1" ? bg1 : null),
}));

function installDom() {
  const style = new Map<string, string>();
  vi.stubGlobal("window", { requestAnimationFrame: (fn: () => void) => (fn(), 0) });
  vi.stubGlobal("document", {
    documentElement: {
      setAttribute: () => {},
      classList: { add: () => {}, remove: () => {} },
      style: {
        getPropertyValue: (name: string) => style.get(name) ?? "",
        setProperty: (name: string, value: string) => void style.set(name, value),
        removeProperty: (name: string) => void style.delete(name),
      },
    },
    createElement: () => ({ getContext: () => ({ fillStyle: "" }) }),
  });
}

async function freshDerive() {
  vi.resetModules();
  return import("../derive");
}

const prefs = { mode: "dark", chatWidth: "default" } as never;
const backgroundCalls = () => nativeInvoke.mock.calls.filter((c) => (c as unknown[])[0] === "window_set_background");

beforeEach(() => {
  vi.unstubAllGlobals();
  nativeInvoke.mockClear();
  installDom();
});

describe("native window background", () => {
  it("syncs and saves the shipped palette's bg1", async () => {
    const { applyTheme } = await freshDerive();
    bg1 = SHIPPED;
    applyTheme(prefs, { systemPrefersDark: true });
    expect(backgroundCalls().at(-1)).toEqual(["window_set_background", { color: SHIPPED }]);
  });

  it("follows a generated theme across mode switches without saving it", async () => {
    const { applyTheme } = await freshDerive();
    bg1 = TINTED_LIGHT;
    applyTheme({ ...(prefs as object), mode: "light" } as never, { systemPrefersDark: true, overrides: { "--bg1": bg1 } });
    expect(backgroundCalls().at(-1)).toEqual(["window_set_background", { color: TINTED_LIGHT, persist: false }]);
    bg1 = TINTED_DARK;
    applyTheme(prefs, { systemPrefersDark: true, overrides: { "--bg1": bg1 } });
    expect(backgroundCalls().at(-1)).toEqual(["window_set_background", { color: TINTED_DARK, persist: false }]);
  });

  it("saves a saved theme's background for the next launch", async () => {
    const { applyTheme } = await freshDerive();
    bg1 = TINTED_DARK;
    applyTheme(prefs, { systemPrefersDark: true, overrides: { "--bg1": bg1 }, persistBackground: true });
    expect(backgroundCalls().at(-1)).toEqual(["window_set_background", { color: TINTED_DARK }]);
  });
});
