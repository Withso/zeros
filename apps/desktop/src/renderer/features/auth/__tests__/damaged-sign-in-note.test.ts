// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  user: null as { sub: string } | null,
  lost: false as boolean | undefined,
  slow: undefined as Promise<void> | undefined,
  commands: [] as string[],
  events: new Map<string, (payload?: unknown) => unknown>(),
}));
vi.mock("../../../platform/runtime", async original => ({
  ...await original<typeof import("../../../platform/runtime")>(),
  isElectron: () => true, isLocalDevelopment: () => false,
  nativeInvoke: async (command: string) => {
    io.commands.push(command);
    if (command === "auth_get_session_user") return io.user;
    if (command === "auth_get_access_token") return { access_token: io.user && "fixture", account: io.user?.sub };
    if (command === "auth_list_accounts") { await io.slow; return { accounts: [], savedSignInLost: io.lost }; }
    if (command === "auth_clear_session") {
      io.user = null;
      await io.events.get("auth-store-changed")?.();
      return true;
    }
    if (command === "auth_start_signin") return { mode: "workos", expiresAt: Date.now() + 60_000 };
    return {};
  },
  nativeListen: async (name: string, listener: () => unknown) => { io.events.set(name, listener); return () => {}; },
}));

const NOTE = "Your saved sign-ins couldn’t be read.Please sign in again.";
const OWNER = "https://control.example.test";
const ada = { sub: "ada", accountId: "ada", email: "ada@example.test", name: null, provider: "workos" };
const page = () => document.body.textContent ?? "";
const note = () => [...document.querySelectorAll("p")].find(line => line.textContent === NOTE);
let stop: () => void, signOut: () => Promise<void>;

/** A start of the app: the window's own storage stays, everything else is new. */
async function start() {
  vi.resetModules();
  const { AuthProvider } = await import("../auth-context");
  const { AuthGate } = await import("../auth-gate");
  const { useAuth } = await import("../use-auth");
  const { accountPresentationOwner, bindAccountPresentationOwner } = await import("../../../platform/account-presentation-cache");
  const App = () => { signOut = useAuth().signOut; return "app"; };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  stop = () => { act(() => root.unmount()); document.body.replaceChildren(); };
  await act(async () => root.render(createElement(AuthProvider, {
    // What the app does with the identity, reduced to the part that is remembered.
    onStoredIdentity: user => { bindAccountPresentationOwner(user && accountPresentationOwner(OWNER, user.sub)); },
    children: createElement(AuthGate, null, createElement(App)),
  })));
}
/** The app ran signed in and ended. */
async function wasSignedIn() {
  io.user = ada;
  await start();
  expect(page()).toBe("app");
  stop();
  io.user = null;
}
const press = (label: string) => act(async () => {
  [...document.querySelectorAll("button")].find(button => button.textContent?.startsWith(label))!.click();
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  io.user = null; io.lost = false; io.slow = undefined; io.commands.length = 0; io.events.clear();
});
afterEach(() => { stop(); vi.unstubAllGlobals(); });

it("says why the person has to sign in again, quietly", async () => {
  await wasSignedIn();
  io.lost = true;
  await start();
  expect(note()?.className).toBe("text-fg2 text-sm");
  expect(document.querySelector("[role=alert]")).toBeNull();
});

it("says it once: not after Sign in was pressed, nor at the next start", async () => {
  await wasSignedIn();
  io.lost = true;
  await start();
  await press("Sign in");
  expect(io.commands).toContain("auth_start_signin");
  expect(note()).toBeUndefined();
  await press("Cancel");
  expect(page()).toContain("Sign in");
  expect(note()).toBeUndefined();
  stop();
  await start();
  expect(note()).toBeUndefined();
});

it.each([["while the browser is open", false], ["after Cancel", true]])("doesn't bring it up %s when the answer comes late", async (_, cancel) => {
  await wasSignedIn();
  io.lost = true;
  let answer!: () => void;
  io.slow = new Promise(resolve => { answer = resolve; });
  await start();
  await press("Sign in");
  if (cancel) await press("Cancel");
  await act(async () => answer());
  if (!cancel) await press("Cancel");
  expect(page()).toContain("Sign in");
  expect(note()).toBeUndefined();
});

it.each([
  ["at a first start", false, false],
  ["when the file is gone but not damaged", true, false],
  ["when the damaged file belonged to nobody who was signed in", false, true],
  ["when an older main process says nothing about it", true, undefined],
])("says nothing %s", async (_, before, lost) => {
  if (before) await wasSignedIn();
  io.lost = lost;
  await start();
  expect(page()).toContain("Sign in");
  expect(note()).toBeUndefined();
});

it("says nothing after a normal sign-out, also when the file is damaged later", async () => {
  io.user = ada;
  await start();
  await act(async () => signOut());
  expect(page()).toContain("Sign in");
  expect(note()).toBeUndefined();
  stop();
  io.lost = true;
  await start();
  expect(note()).toBeUndefined();
});

it("says nothing in the app while the person is still signed in", async () => {
  io.user = ada; io.lost = true;
  await start();
  expect(page()).toBe("app");
});

it("says it when the damage is found while the app runs", async () => {
  io.user = ada;
  await start();
  io.user = null; io.lost = true;
  await act(async () => { await io.events.get("auth-store-changed")!(); });
  expect(note()).toBeDefined();
  // Signing in ends it, also for a later sign-out.
  io.user = ada; io.lost = false;
  await act(async () => { await io.events.get("auth-signin-complete")!(); });
  expect(page()).toBe("app");
  await act(async () => signOut());
  expect(note()).toBeUndefined();
});

it("gives way to the reason a sign-in failed", async () => {
  await wasSignedIn();
  io.lost = true;
  await start();
  await act(async () => { await io.events.get("auth-security-revoked")!({ reason: "revoked" }); });
  expect(document.querySelector("[role=alert]")?.textContent).toContain("Sign in again");
  expect(note()).toBeUndefined();
});

it("clears a connection failure on retry and accepts the next sign-in", async () => {
  await start();
  await press("Sign in");
  await act(async () => { io.events.get("auth-signin-error")!({ reason: "exchange_unavailable" }); });
  const message = "We couldn't reach the sign-in service. Check your connection and click Sign in again.";
  expect(page()).toContain(message);
  await press("Sign in");
  expect(page()).not.toContain(message);
  expect(io.commands.filter(command => command === "auth_start_signin")).toHaveLength(2);
  io.user = ada;
  await act(async () => { await io.events.get("auth-signin-complete")!(); });
  expect(page()).toBe("app");
});

it("refreshes the menu when main removes a refused account during sign-out", async () => {
  io.user = ada;
  await start();
  await act(async () => signOut());
  const cleared = io.commands.indexOf("auth_clear_session");
  expect(cleared).toBeGreaterThan(-1);
  expect(io.commands.slice(cleared)).toContain("auth_list_accounts");
});
