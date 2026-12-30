import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  controlPlane: "",
  appOrigin: "",
  auth: {} as Record<string, string>,
  opened: [] as string[],
  relays: [] as Array<{ store?: unknown; register: ReturnType<typeof vi.fn>; deliver: ReturnType<typeof vi.fn> }>,
  localStore: { kind: "callback-only mailbox" },
  localStoreCalls: 0,
  showMainWindow: vi.fn(() => true),
  tellWindow: vi.fn(),
}));

vi.mock("../../../../src/engine/runtime", () => ({ channel: () => "dev", schemeForChannel: () => "zeros-dev" }));
vi.mock("../../../control-plane-fetch", () => ({ controlPlaneFetch: vi.fn() }));
vi.mock("../../../app-base-url", () => ({ appBaseUrl: () => m.appOrigin }));
vi.mock("../../../workos-desktop-config", () => ({ desktopAuthConfig: () => m.auth }));
vi.mock("../../../workos-desktop-account", () => ({
  controlPlaneBaseUrl: () => m.controlPlane,
  resolveWorkOSDesktopAccountId: vi.fn(),
}));
vi.mock("../../../workos-desktop-runtime", () => ({ workOSDesktopClientForMain: () => ({ exchangeCode: vi.fn() }) }));
vi.mock("../../../workos-desktop-revocation", () => ({ requestWorkOSDesktopRevocation: vi.fn() }));
vi.mock("../../events", () => ({ emitEvent: vi.fn(), showMainWindow: m.showMainWindow, tellWindow: m.tellWindow }));
vi.mock("../auth-session", () => ({ persistWorkOSSession: vi.fn() }));
vi.mock("../../../deep-link", () => ({ openDesktopAuthBrowser: async (url: string) => { m.opened.push(url); } }));
vi.mock("../../../local-dev-callback-store", () => ({
  localDevCallbackStore: () => { m.localStoreCalls++; return m.localStore; },
}));
vi.mock("../../../workos-dev-callback-relay", () => ({
  WorkOSDevCallbackRelay: class {
    register = vi.fn(() => () => undefined);
    deliver = vi.fn(() => true);
    constructor(readonly store?: unknown) { m.relays.push(this); }
  },
}));

const devWeb = "client_01M8NWEJ557JGCGSVPW0PBSCK5";
const previewAuth = {
  provider: "workos",
  desktopClientId: "client_01M8NWR2XZFAHM8P6GFB08D96C",
  issuer: `https://api.workos.com/user_management/${devWeb}`,
  jwksUrl: `https://api.workos.com/sso/jwks/${devWeb}`,
  audience: "https://dev-api.zeros.build",
};
const alphaAuth = {
  provider: "workos",
  desktopClientId: "client_desktop_example",
  issuer: "https://api.workos.com/user_management/client_web_example",
  jwksUrl: "https://api.workos.com/sso/jwks/client_web_example",
  audience: "https://api-alpha.zeros.build",
};
const preview = "https://dev-api.zeros.build/p/zd-2/0123456789ab";
const priorShared = process.env.ZEROS_SHARED_SECRETS_DIR;

async function start() {
  const auth = await import("../workos-auth");
  const result = await auth.authStartSignIn({} as never, undefined as never);
  auth.authCancelSignIn({} as never, undefined as never);
  return { auth, result };
}

beforeEach(() => {
  vi.resetModules();
  m.opened = []; m.relays = []; m.localStoreCalls = 0;
  m.showMainWindow.mockClear(); m.tellWindow.mockClear();
});
afterEach(() => {
  if (priorShared === undefined) delete process.env.ZEROS_SHARED_SECRETS_DIR;
  else process.env.ZEROS_SHARED_SECRETS_DIR = priorShared;
});

describe("Dev WorkOS sign-in against a Zeros Dev preview", () => {
  beforeEach(() => {
    m.controlPlane = preview; m.appOrigin = "https://dev-app.zeros.build"; m.auth = previewAuth;
    delete process.env.ZEROS_SHARED_SECRETS_DIR;
  });

  it("opens the sign-in page under the preview's app router path", async () => {
    const { result } = await start();
    expect(result).toMatchObject({ mode: "workos" });
    const opened = new URL(m.opened[0]!);
    expect(`${opened.origin}${opened.pathname}`).toBe("https://dev-app.zeros.build/p/zd-2/0123456789ab/auth/desktop");
    expect(opened.searchParams.get("state")).toMatch(/^zeros-dev\.[A-Za-z0-9_-]{43}$/);
  });

  it("routes an isolated copy's callback through the callback-only mailbox, never a shared session store", async () => {
    const { auth } = await start();
    expect(m.relays).toHaveLength(1);
    expect(m.relays[0]!.store).toBe(m.localStore);
    const state = new URL(m.opened[0]!).searchParams.get("state");
    expect(m.relays[0]!.register).toHaveBeenCalledWith(state, expect.any(Number), expect.any(Function));
    // A callback the OS hands to this copy for a sibling's attempt is relayed to that sibling.
    const sibling = { state: `zeros-dev.${"s".repeat(43)}`, code: "synthetic-code", error: null };
    expect(auth.acceptWorkOSDesktopCallback(sibling)).toBe(true);
    expect(m.relays[0]!.deliver).toHaveBeenCalledWith(sibling);
  });
});

describe("Dev WorkOS sign-in against Alpha is unchanged", () => {
  beforeEach(() => {
    m.controlPlane = "https://api-alpha.zeros.build"; m.appOrigin = "https://app-alpha.zeros.build"; m.auth = alphaAuth;
  });

  it("uses the bare Alpha app origin and the shared store's relay", async () => {
    process.env.ZEROS_SHARED_SECRETS_DIR = "/fixture/shared";
    await start();
    expect(m.opened[0]).toMatch(/^https:\/\/app-alpha\.zeros\.build\/auth\/desktop\?state=zeros-dev\./);
    expect(m.relays).toHaveLength(1);
    expect(m.relays[0]!.store).toBeUndefined();
    expect(m.localStoreCalls).toBe(0);
  });

  it("keeps an isolated Alpha copy without relay routing", async () => {
    delete process.env.ZEROS_SHARED_SECRETS_DIR;
    await start();
    expect(m.opened[0]).toMatch(/^https:\/\/app-alpha\.zeros\.build\/auth\/desktop\?state=zeros-dev\./);
    expect(m.relays).toHaveLength(0);
    expect(m.localStoreCalls).toBe(0);
  });
});

describe("back from the browser while the window is closed", () => {
  beforeEach(() => {
    m.controlPlane = "https://api-alpha.zeros.build"; m.appOrigin = "https://app-alpha.zeros.build"; m.auth = alphaAuth;
  });
  const begin = async () => {
    const auth = await import("../workos-auth");
    await auth.authStartSignIn({} as never, undefined as never);
    return { auth, state: new URL(m.opened[0]!).searchParams.get("state")! };
  };

  it("opens the window for this app's own sign-in, once, and tells it how that went", async () => {
    delete process.env.ZEROS_SHARED_SECRETS_DIR;
    const { auth, state } = await begin();
    expect(auth.acceptWorkOSDesktopCallback({ state: `zeros-dev.${"x".repeat(43)}`, code: "synthetic-code", error: null })).toBe(false);
    expect(m.showMainWindow).not.toHaveBeenCalled();
    const callback = { state, code: "synthetic-code", error: null };
    expect(auth.acceptWorkOSDesktopCallback(callback)).toBe(true);
    expect(m.showMainWindow).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(m.tellWindow).toHaveBeenCalled());
    // The exchange fails here: its result comes without opening a window that was closed meanwhile.
    expect(m.tellWindow).toHaveBeenCalledExactlyOnceWith("auth-signin-error", expect.anything(), { open: false });
    expect(auth.acceptWorkOSDesktopCallback(callback)).toBe(false);
    expect(m.showMainWindow).toHaveBeenCalledOnce();
  });

  it("leaves the window alone when another copy of Zeros gets it", async () => {
    process.env.ZEROS_SHARED_SECRETS_DIR = "/fixture/shared";
    const { auth, state } = await begin();
    auth.acceptWorkOSDesktopCallback({ state, code: "synthetic-code", error: null });
    expect(m.relays[0]!.deliver).toHaveBeenCalledOnce();
    expect(m.showMainWindow).not.toHaveBeenCalled();
    // The one that asked hears of it through the relay.
    const accept = m.relays[0]!.register.mock.calls[0]![2] as (callback: unknown) => boolean;
    expect(accept({ state, code: "synthetic-code", error: null })).toBe(true);
    expect(m.showMainWindow).toHaveBeenCalledOnce();
    auth.authCancelSignIn({} as never, undefined as never);
  });
});
