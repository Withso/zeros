// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  user: null as { sub: string } | "unreadable" | null,
  token: null as Promise<{ access_token: string | null }> | null,
  events: new Map<string, (payload?: unknown) => unknown>(),
}));
vi.mock("../../../platform/runtime", async original => ({
  ...await original<typeof import("../../../platform/runtime")>(),
  isElectron: () => true, isLocalDevelopment: () => false,
  nativeInvoke: async (command: string) => command === "auth_get_session_user" ? io.user : command === "auth_get_access_token" ? io.token : {},
  nativeListen: async (name: string, listener: () => unknown) => { io.events.set(name, listener); return () => {}; },
}));
vi.mock("../login-screen", () => ({ LoginScreen: () => "sign-in page" }));

const account = (name: string) => ({ sub: name, accountId: name, email: `${name}@example.test`, name: null, provider: "workos" });
let seen: string[], stop: () => void;

/** What the app is told about its account, from its first frame on. */
async function start() {
  const { AuthProvider } = await import("../auth-context");
  const { AuthGate } = await import("../auth-gate");
  const { useAuth } = await import("../use-auth");
  const App = () => { const { status, userId } = useAuth(); const now = `${userId}: ${status}`; if (seen.at(-1) !== now) seen.push(now); return "app"; };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  stop = () => act(() => root.unmount());
  await act(async () => root.render(createElement(AuthProvider, null, createElement(AuthGate, null, createElement(App)))));
}
const signIn = async (name: string) => {
  let answer!: (token: string | null) => void;
  io.user = account(name);
  io.token = new Promise(resolve => { answer = token => resolve({ access_token: token }); });
  await act(async () => { void io.events.get("auth-signin-complete")!(); });
  return (token: string | null) => act(async () => answer(token));
};

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  io.user = null; io.token = Promise.resolve({ access_token: null }); io.events.clear(); seen = [];
});
afterEach(() => { stop(); document.body.replaceChildren(); vi.unstubAllGlobals(); });

it("never says signed out between a sign-in and its token", async () => {
  await start();
  expect([document.body.textContent, seen]).toEqual(["sign-in page", []]);
  const token = await signIn("ada");
  expect([document.body.textContent, seen]).toEqual(["app", ["ada: loading"]]);
  await token("fixture");
  expect(seen).toEqual(["ada: loading", "ada: authenticated"]);
});

it("nor while another account takes over", async () => {
  await start();
  await (await signIn("ada"))("fixture");
  seen = [];
  await (await signIn("bo"))("fixture");
  expect(seen).toEqual(["bo: loading", "bo: authenticated"]);
});

it("says so when no token comes, as without a network", async () => {
  await start();
  await (await signIn("ada"))(null);
  expect([document.body.textContent, seen]).toEqual(["app", ["ada: loading", "ada: unauthenticated"]]);
});

it("shows the same connection guidance when adding an account and keeps the current one", async () => {
  await start();
  await (await signIn("ada"))("fixture");
  const { toast } = await import("../../../shared/ui/primitives/elements");
  const error = vi.spyOn(toast, "error").mockReturnValue("fixture");
  try {
    await act(async () => { io.events.get("auth-signin-error")!({ reason: "exchange_unavailable" }); });
    expect(error).toHaveBeenCalledExactlyOnceWith(
      "We couldn't reach the sign-in service. Check your connection and click Sign in again.",
    );
    expect(seen.at(-1)).toBe("ada: authenticated");
  } finally {
    error.mockRestore();
  }
});

it("leaves sign-in when main recovers the session the window could not read", async () => {
  io.user = "unreadable";
  await start();
  expect(document.body.textContent).toBe("sign-in page");
  io.user = account("ada");
  io.token = Promise.resolve({ access_token: "fixture" });
  await act(async () => { await io.events.get("auth-store-changed")!(); });
  expect(document.body.textContent).toBe("app");
  expect(seen.at(-1)).toBe("ada: authenticated");
});
