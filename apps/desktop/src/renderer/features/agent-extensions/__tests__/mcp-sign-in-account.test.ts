// @vitest-environment jsdom
// Signing in an account that isn't the Default (Cust-MCP-Accounts #1): the
// gateway answers with the status of the account the server runs with, so it
// is not this sign-in's result. The toast names the account that signed in,
// and the server's status stays the running account's.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
  authorize: vi.fn(),
  cloudStatus: vi.fn(),
}));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({ ...await original<object>(), toast: fixture.toast }));
vi.mock("../../../platform/bridge/workspace-bridge", async (original) => ({
  ...await original<typeof import("../../../platform/bridge/workspace-bridge")>(),
  bridgeMcpGatewayAuthorize: fixture.authorize,
}));
vi.mock("../mcp-cloud-api", async (original) => ({
  ...await original<typeof import("../mcp-cloud-api")>(),
  startCloudMcpAuth: vi.fn(async () => ({ attemptId: "a1", authorizationUrl: "https://auth.example/", expiresAt: Date.now() + 60_000 })),
  cloudMcpAuthStatus: fixture.cloudStatus,
}));
vi.mock("../../../platform/app", async (original) => ({ ...await original<typeof import("../../../platform/app")>(), shellOpenUrl: vi.fn(async () => {}) }));

const { useMcpSignIn } = await import("../customize/mcp-sign-in");
const { mcpConnectionCache, mcpConnectionKey } = await import("../mcp-connection-status");
type Hook = ReturnType<typeof useMcpSignIn>;

let host: HTMLDivElement;
let root: Root;
let hook: Hook;
function Probe() { hook = useMcpSignIn(true); return null; }
const server = { name: "linear", transport: "http", url: "https://linear.example/mcp", auth: "oauth" };
const bridge = { executionIdentity: { kind: "local" } } as never;
const local = (extra: Record<string, unknown>) => ({ kind: "local" as const, key: "local:linear", name: "linear", server, bridge, execution: "", statusKey: "status", ...extra });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mcpConnectionCache.clear();
  fixture.toast.success.mockReset(); fixture.toast.error.mockReset();
  // The server runs with its Default, which still needs sign-in.
  fixture.authorize.mockReset().mockResolvedValue({ name: "linear", url: server.url, state: "needs-auth", toolCount: 0 });
  fixture.cloudStatus.mockReset().mockResolvedValue({ status: "connected" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("signing in an account that isn't the Default", () => {
  it("names the This computer account and keeps the Default's status", async () => {
    const signedIn = vi.fn();
    await act(async () => { await hook.signIn(local({ accountId: "acc-2", account: { name: "Personal", isDefault: false }, onSignedIn: signedIn })); });
    expect(fixture.toast.success).toHaveBeenCalledWith("Signed in to linear as Personal");
    expect(fixture.toast.error).not.toHaveBeenCalled();
    expect(signedIn).toHaveBeenCalled();
    expect(mcpConnectionCache.getSnapshot(mcpConnectionKey("status", server)).data).toBeUndefined();
  });

  it("says a new This computer account was added", async () => {
    await act(async () => { await hook.signIn(local({ accountId: "acc-3", account: { name: null, isDefault: false, added: true } })); });
    expect(fixture.toast.success).toHaveBeenCalledWith("Account added to linear");
  });

  it("keeps the server's status for its Default", async () => {
    await act(async () => { await hook.signIn(local({ accountId: "acc-1", account: { name: "Acme", isDefault: true } })); });
    expect(fixture.toast.error).toHaveBeenCalledWith("linear: needs-auth");
    expect(mcpConnectionCache.getSnapshot(mcpConnectionKey("status", server)).data).toMatchObject({ status: "needs-auth" });
  });

  it("names a Zeros account too, without marking the server connected", async () => {
    const extension = { id: "11111111-1111-4111-8111-111111111111", config: server, revision: 1 } as never;
    await act(async () => { await hook.signIn({ kind: "cloud", key: "cloud:linear", name: "linear", ownerKey: "owner", extension, accountId: "acc-2", account: { name: "Personal", isDefault: false } }); });
    expect(fixture.toast.success).toHaveBeenCalledWith("Signed in to linear as Personal");
    expect(mcpConnectionCache.getSnapshot(mcpConnectionKey("owner", server, extension)).data).toBeUndefined();
  });
});
