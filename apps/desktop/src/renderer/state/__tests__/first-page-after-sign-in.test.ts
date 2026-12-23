// @vitest-environment jsdom
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  user: null as object | null, tokenMs: 20, token: true, me: "answers" as "answers" | "fails",
  listeners: new Map<string, () => unknown>(), wait: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
}));
vi.mock("../../platform/runtime", async original => ({
  ...await original<typeof import("../../platform/runtime")>(), isElectron: () => true, isLocalDevelopment: () => false,
  nativeListen: async (name: string, listener: () => unknown) => { io.listeners.set(name, listener); return () => {}; },
  nativeInvoke: async (command: string) => {
    if (command === "auth_get_session_user") return io.user;
    if (command !== "auth_get_access_token") return null;
    if (!io.user) return { access_token: null };
    await io.wait(io.tokenMs);
    return { access_token: io.token ? "made-up" : null, account: "account-a" };
  },
}));
vi.mock("../../config/release-channel", async original => ({
  ...await original<typeof import("../../config/release-channel")>(), isFeatureEnabled: () => true,
}));
vi.mock("../../features/update/control-plane-fetch", () => ({ controlPlaneFetch: async () => {
  await io.wait(20);
  if (io.me === "fails") throw new TypeError("offline");
  const personal = { id: "11111111-1111-4111-8111-111111111111", slug: "ada", name: "Ada", role: "owner", isPersonal: true, isDefault: true, defaultTeamId: null,
    workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false, canCreate: false }, seat: "pro" };
  return new Response(JSON.stringify({ user: { id: "aaaaaaaa-1111-4111-8111-111111111111", email: "ada@example.test", displayName: null, staffRole: null }, organizations: [personal], teams: [personal] }));
} }));
vi.mock("../../features/team/team-sync", () => ({ requestTeamResync: vi.fn() }));

let seen: string[], root: Root;

// Every frame counts, so nothing here gathers React's updates.
beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("VITE_CONTROL_PLANE_URL", "https://api.example.test");
  localStorage.clear();
  Object.assign(io, { user: null, tokenMs: 20, token: true, me: "answers" });
  const pages: string[] = seen = [];
  const React = await import("react");
  function Page({ name }: { name: string }) {
    React.useLayoutEffect(() => { if (pages.at(-1) !== name) pages.push(name); });
    return null;
  }
  vi.doMock("../../features/auth/login-screen", () => ({ LoginScreen: () => React.createElement(Page, { name: "sign-in" }) }));
  const [{ createRoot }, { AuthGate, AuthProvider }, { installAccountPresentationIdentity }, { useCloudListPending }] = await Promise.all([
    import("react-dom/client"), import("../../features/auth"), import("../account-presentation"), import("../cloud-list-pending")]);
  const Home = () => React.createElement(Page, { name: useCloudListPending() ? "waits" : "new workspace" });
  root = createRoot(document.createElement("div"));
  root.render(React.createElement(AuthProvider, { onStoredIdentity: installAccountPresentationIdentity } as never, React.createElement(AuthGate, null, React.createElement(Home))));
  await vi.waitFor(() => expect(seen).toEqual(["sign-in"]));
});
afterEach(() => { root.unmount(); vi.unstubAllEnvs(); });

/** Main says that the session changed, and a moment later that the sign-in is complete. */
async function signIn(apart: number): Promise<void> {
  io.user = { sub: "account-a", accountId: "account-a", email: "ada@example.test", name: null, provider: "workos" };
  const first = io.listeners.get("auth-store-changed")!();
  await io.wait(apart);
  await Promise.all([first, io.listeners.get("auth-signin-complete")!()]);
  await io.wait(80);
}

it.each([0, 5, 30])("waits from the first moment after a sign-in, with main's two messages %i ms apart", async apart => {
  await signIn(apart);
  expect(seen).toEqual(["sign-in", "waits"]);
});

it.each<[string, Partial<typeof io>]>([["the account can't be read", { me: "fails" }], ["there is no live session, as without a network", { token: false }]])("opens the page when %s", async (_, state) => {
  Object.assign(io, state);
  await signIn(5);
  expect(seen.at(-1)).toBe("new workspace");
});
