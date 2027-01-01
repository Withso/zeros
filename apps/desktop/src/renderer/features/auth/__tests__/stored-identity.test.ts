import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../../platform/runtime", () => ({ isLocalDevelopment: () => false, nativeInvoke: io.invoke }));
const user = { sub: "account-a", email: "a@example.test", name: null, provider: "workos" as const };
beforeEach(() => { vi.resetModules(); io.invoke.mockReset(); });

/** Sign an identity in the way main does: resync reads it and its bearer. */
async function signIn(auth: typeof import("../auth-store"), identity: typeof user, token: string) {
  io.invoke.mockImplementation((command: string) => Promise.resolve(
    command === "auth_get_session_user" ? identity : { access_token: token, account: identity.sub },
  ));
  await auth.resync();
}
afterEach(() => vi.restoreAllMocks());

it("reads main's stored identity before waiting for token refresh", async () => {
  const auth = await import("../auth-store");
  let finish!: (value: { access_token: string | null }) => void;
  io.invoke.mockImplementation((command: string) => command === "auth_get_session_user" ? Promise.resolve(user)
    : new Promise(resolve => { finish = resolve; }));
  const pending = auth.resync();
  await Promise.resolve();
  expect(io.invoke.mock.calls[0]?.[0]).toBe("auth_get_session_user");
  expect(auth.getStoredAuthUser()).toEqual(user);
  finish({ access_token: null });
  await pending;
  expect(auth.getStoredAuthUser()).toEqual(user);
});

it("does not publish a token read completed after sign-out", async () => {
  const auth = await import("../auth-store");
  let finish!: (value: { access_token: string | null }) => void;
  io.invoke.mockImplementation((command: string) => command === "auth_get_access_token"
    ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(command === "auth_get_session_user" ? user : undefined));
  const pending = auth.getSession();
  await auth.signOut("local");
  finish({ access_token: "late-fixture-session" });
  expect(await pending).toBeNull();
});

it("looks once more when the same account's session was looked at again meanwhile, as main's two messages at a sign-in make happen", async () => {
  const auth = await import("../auth-store");
  await signIn(auth, user, "first-fixture");
  let finish!: (value: object) => void, reads = 0;
  io.invoke.mockImplementation((command: string) => command === "auth_get_session_user" ? Promise.resolve(user)
    : ++reads === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ access_token: "newest-fixture", account: user.sub }));
  const asked = auth.getSession();
  await auth.resync();
  finish({ access_token: "older-fixture", account: user.sub });
  expect((await asked)?.access_token).toBe("newest-fixture");
});

it.each(["known", "not known yet"])("never gives another account's session to whoever asked before a switch, with the new one %s", async state => {
  const auth = await import("../auth-store"), other = { ...user, sub: "account-b", email: "b@example.test" };
  await signIn(auth, user, "fixture-a");
  let finish!: (value: object) => void, name!: () => void, reads = 0;
  const named = new Promise<void>(resolve => { name = resolve; });
  let users = 0;
  io.invoke.mockImplementation((command: string) => command === "auth_get_session_user" ? (++users === 1 && state !== "known" ? named.then(() => other) : Promise.resolve(other))
    : ++reads === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ access_token: "fixture-b", account: other.sub }));
  const asked = auth.getSession(), switched = auth.resync();
  if (state === "known") await switched;
  finish({ access_token: "fixture-a", account: user.sub });
  expect(await asked).toBeNull();
  name();
  expect((await switched)?.access_token).toBe("fixture-b");
});

it("refuses new bearer reads while native sign-out is still settling", async () => {
  const auth = await import("../auth-store");
  let finish!: () => void;
  io.invoke.mockImplementation((command: string) => command === "auth_clear_session"
    ? new Promise<void>(resolve => { finish = resolve; })
    : Promise.resolve(command === "auth_get_session_user" ? user : { access_token: "retiring-fixture-session" }));
  const pending = auth.signOut("local");
  expect(await auth.getSession()).toBeNull();
  finish(); await pending;
});

it("does not restore a retiring identity from a resync while native sign-out is pending", async () => {
  const auth = await import("../auth-store");
  await signIn(auth, user, "fixture-session");
  let finish!: () => void;
  io.invoke.mockImplementation((command: string) => command === "auth_clear_session"
    ? new Promise<void>(resolve => { finish = resolve; })
    : Promise.resolve(command === "auth_get_session_user" ? user : { access_token: "retiring-fixture-session" }));
  const pending = auth.signOut("local");
  try {
    await auth.resync();
    expect(auth.getStoredAuthUser()).toBeNull();
    expect(await auth.getSession()).toBeNull();
  } finally { finish(); await pending; }
});

it("does not republish an earlier account across A → B → A token refresh", async () => {
  const auth = await import("../auth-store");
  let finish!: (value: { access_token: string; account: string }) => void;
  io.invoke.mockImplementation((command: string) => command === "auth_get_session_user" ? Promise.resolve(user)
    : new Promise(resolve => { finish = resolve; }));
  const observed: (string | null)[] = [];
  auth.onAuthStateChange(session => observed.push(session?.access_token ?? null));
  const pending = auth.resync();
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  const held = finish;
  await signIn(auth, { ...user, sub: "account-b" }, "fixture-b");
  await signIn(auth, user, "fixture-new-a");
  held({ access_token: "fixture-old-a", account: "account-a" });
  await pending;
  expect(observed.filter(value => value !== null)).toEqual(["fixture-b", "fixture-new-a"]);
});

it("retires the old bearer before publishing a replacement identity with refresh pending", async () => {
  const auth = await import("../auth-store");
  await signIn(auth, user, "fixture-a");
  let finish!: (value: { access_token: string | null }) => void;
  io.invoke.mockImplementation((command: string) => command === "auth_get_session_user"
    ? Promise.resolve({ ...user, sub: "account-b" })
    : new Promise(resolve => { finish = resolve; }));
  const observed: string[] = [];
  auth.onAuthStateChange(session => observed.push(`session:${session?.access_token ?? null}`));
  auth.onStoredIdentityChange(identity => observed.push(`identity:${identity?.sub ?? null}`));
  const pending = auth.resync();
  await Promise.resolve();
  expect(observed).toEqual(["session:null", "identity:account-b"]);
  finish({ access_token: null });
  await pending;
});

it("discards a bearer that belongs to another account after a switch between reads", async () => {
  const auth = await import("../auth-store");
  const other = { ...user, sub: "account-b", accountId: "account-b", email: "b@example.test" };
  io.invoke.mockImplementation((command: string) => Promise.resolve(
    command === "auth_get_session_user" ? other : { access_token: "token-for-a", account: "account-a" },
  ));
  expect(await auth.getSession()).toBeNull();
  io.invoke.mockImplementation((command: string) => Promise.resolve(
    command === "auth_get_session_user" ? other : { access_token: "token-for-b", account: "account-b" },
  ));
  expect(await auth.getSession()).toEqual({ access_token: "token-for-b", user: other });
});

it("switches accounts through main and republishes the new identity", async () => {
  const auth = await import("../auth-store");
  const other = { ...user, sub: "account-b", accountId: "account-b", email: "b@example.test" };
  let current: typeof user | typeof other = user;
  io.invoke.mockImplementation((command: string, args?: { accountId?: string }) => {
    if (command === "auth_switch_account") {
      expect(args).toEqual({ accountId: "account-b" });
      current = other;
      return Promise.resolve({ status: "switched" });
    }
    if (command === "auth_get_session_user") return Promise.resolve(current);
    return Promise.resolve({ access_token: `token-for-${current.sub}`, account: current.sub });
  });
  await auth.resync();
  expect(auth.getStoredAuthUser()).toEqual(user);
  await expect(auth.switchAccount("account-b")).resolves.toBe("switched");
  expect(auth.getStoredAuthUser()).toEqual(other);
  await expect(auth.getSession()).resolves.toEqual({ access_token: "token-for-account-b", user: other });

  io.invoke.mockImplementation((command: string) => Promise.resolve(
    command === "auth_switch_account" ? { status: "unavailable" } : command === "auth_get_session_user" ? other : { access_token: "x", account: "account-b" },
  ));
  await expect(auth.switchAccount("account-a")).resolves.toBe("unavailable");
  expect(auth.getStoredAuthUser()).toEqual(other);
});

it("opens sign-in without retiring saved presentation on an unreadable start", async () => {
  const auth = await import("../auth-store");
  const identity = vi.fn(), state = vi.fn();
  auth.onStoredIdentityChange(identity);
  auth.onAuthStateChange(state);
  io.invoke.mockImplementation(async (_name, args) => args?.distinguishUnreadable ? "unreadable" : null);
  expect(await auth.resync()).toBeNull();
  expect(state).toHaveBeenCalledWith(null);
  expect(identity).not.toHaveBeenCalled();
  expect(auth.getStoredAuthUser()).toBeUndefined();
  await signIn(auth, user, "restored");
  expect(identity).toHaveBeenCalledExactlyOnceWith(user);
});

it("retains the verified account if the file goes offline during restore", async () => {
  const auth = await import("../auth-store");
  const identity = vi.fn();
  auth.onStoredIdentityChange(identity);
  io.invoke.mockResolvedValueOnce(user).mockResolvedValueOnce({ access_token: null }).mockResolvedValueOnce("unreadable");
  expect(await auth.resync()).toBeNull();
  expect(auth.getStoredAuthUser()).toEqual(user);
  expect(identity).toHaveBeenCalledExactlyOnceWith(user);
});
