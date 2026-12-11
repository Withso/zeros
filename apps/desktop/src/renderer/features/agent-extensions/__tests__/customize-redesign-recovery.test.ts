// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "11111111-1111-4111-8111-111111111111";
const SERVER = "66666666-6666-4666-8666-666666666666";

const fixture = vi.hoisted(() => ({
  recovery: null as null | { id: string; serverId: string; organizationId: string },
  listeners: new Set<() => void>(),
  consumed: [] as string[],
  rows: [] as unknown[],
  authStarts: 0,
  role: "member",
}));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => null, useBridgeStatus: () => "connected" }));
vi.mock("../../settings/use-settings", async (original) => ({
  ...await original<typeof import("../../settings/use-settings")>(),
  useSettingsLayer: () => ({ layer: { doc: {} }, loading: false, error: null }),
}));
vi.mock("../customize-extensions", () => ({ CustomizeExtensionsSection: () => null }));
vi.mock("../../auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated", startBrowserSignIn: async () => ({ ok: true }) }) }));
vi.mock("../../team/team-store", async (original) => ({
  ...await original<typeof import("../../team/team-store")>(),
  useActiveOrganization: () => ({ id: ORG, name: "Acme", slug: "acme", role: fixture.role, isPersonal: false, logo: null }),
  useTeams: () => ({ me: null, presentation: null, status: "ready", error: null, reload: async () => null }),
}));
vi.mock("../../agent/cloud-failure-navigation", () => ({
  cloudMcpRecoverySnapshot: (organizationId: string) => fixture.recovery?.organizationId === organizationId ? fixture.recovery : null,
  subscribeCloudMcpRecovery: (listener: () => void) => { fixture.listeners.add(listener); return () => fixture.listeners.delete(listener); },
  consumeCloudMcpRecovery: (request: { id: string }) => {
    fixture.consumed.push(request.id);
    fixture.recovery = null;
    for (const listener of fixture.listeners) listener();
  },
}));
vi.mock("../mcp-cloud-api", async () => {
  const { KeyedAsyncCache } = await import("../../../shared/lib/keyed-async-cache");
  return {
    cloudMcpCache: new KeyedAsyncCache(8),
    cloudMcpKey: (organizationId: string) => `key:${organizationId}`,
    readCloudMcp: async () => fixture.rows,
    readCloudMcpRepositories: async () => [],
    probeCloudMcp: () => new Promise(() => {}),
    startCloudMcpAuth: () => { fixture.authStarts++; return new Promise(() => {}); },
    cancelCloudMcpAuth: async () => {},
    cloudMcpAuthStatus: async () => ({ status: "pending" }),
    saveCloudMcp: vi.fn(),
    removeCloudMcp: vi.fn(),
  };
});

const { CustomizeRedesign } = await import("../customize/customize-redesign");
const { setSetting } = await import("../../../platform/settings");
const { cloudMcpCache } = await import("../mcp-cloud-api");

let host: HTMLDivElement;
let root: Root;
const render = async () => {
  await act(async () => root.render(createElement(CustomizeRedesign, { surfaceActive: true })));
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1200);
  setSetting("customize:selection", { category: "skills", provider: "zeros" });
  setSetting(`customize:view:${ORG}`, "local");
  fixture.consumed.length = 0;
  cloudMcpCache.clear();
  fixture.authStarts = 0;
  fixture.role = "member";
  fixture.rows = [{
    id: SERVER, kind: "mcp", owner: "organization", repository: null, revision: 1,
    config: { name: "shared", transport: "http", url: "https://shared.example/mcp", auth: "oauth" },
    secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: false, updatedAt: "2026-01-01T00:00:00Z", oauth: { status: "needs-auth" },
  }];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("cloud MCP failure recovery in the redesign", () => {
  it("opens that server's drawer in its view and starts its sign-in once", async () => {
    fixture.recovery = { id: "r1", serverId: SERVER, organizationId: ORG };
    await render();
    await render();
    const drawer = host.querySelector<HTMLElement>('[role="dialog"]');
    expect(drawer?.textContent).toContain("shared");
    expect(host.querySelector("button[aria-label^='Install MCPs for']")!.getAttribute("aria-label")).toBe("Install MCPs for Acme");
    expect(fixture.consumed).toEqual(["r1"]);
    expect(fixture.authStarts).toBe(1);
    await render();
    expect(fixture.authStarts).toBe(1);
  });

  it("says when the server is no longer available", async () => {
    fixture.rows = [];
    fixture.recovery = { id: "r2", serverId: SERVER, organizationId: ORG };
    await render();
    await render();
    expect(fixture.consumed).toEqual(["r2"]);
    expect(host.textContent).toContain("This MCP server is no longer available in this organization.");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(fixture.consumed).toEqual(["r2"]);
  });

  it.each([["member", false], ["admin", true]])("an empty organization view is one quiet row; Share only for an admin (%s)", async (role, share) => {
    fixture.role = role;
    fixture.rows = [];
    setSetting("customize:selection", { category: "mcp", provider: "zeros" });
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await render();
    const empty = host.querySelector("[data-customize-empty]")!;
    expect(empty.textContent).toBe(share ? "No shared servers yet.Share a server" : "No shared servers yet.");
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Add server")).toBe(share);
    if (!share) return;
    await act(async () => [...empty.querySelectorAll("button")].find((button) => button.textContent === "Share a server")!.click());
    expect(host.querySelector('[role="dialog"]')!.textContent).toContain("Add to Acme");
  });
});
