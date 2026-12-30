// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ heard: new Map<string, number>() }));
vi.mock("../../../platform/runtime", async (original) => ({
  ...await original<typeof import("../../../platform/runtime")>(),
  isElectron: () => true,
  nativeListen: async (name: string) => {
    io.heard.set(name, (io.heard.get(name) ?? 0) + 1);
    return () => { io.heard.set(name, io.heard.get(name)! - 1); };
  },
}));
vi.mock("../use-auth", () => ({ useAuth: () => ({ startBrowserSignIn: vi.fn(), cancelPendingOAuth: vi.fn(), clearOAuthError: vi.fn(), oauthError: null }) }));

afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren(); });

it("takes the menu items only the app can do, and lets go of them once a person is signed in", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { LoginScreen } = await import("../login-screen");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(LoginScreen)));
  // An invite and a folder link aren't chosen here: they may still wait for the sign-in.
  expect(Object.fromEntries(io.heard)).toEqual({ "menu-app-command": 1, "menu-open-project": 1, "menu-help": 1 });
  await act(async () => root.unmount());
  expect([...io.heard.values()]).toEqual([0, 0, 0]);
});
