// @vitest-environment jsdom
// Undo for a removed Zeros server (D75): offered when the control plane keeps
// removed servers, and not by an older one that deletes them for good.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drawerMenu } from "./mcp-drawer-helpers";

const ORG = "11111111-1111-4111-8111-111111111111";
const LINEAR = "88888888-8888-4888-8888-888888888888", NOTION = "66666666-6666-4666-8666-666666666666";

const fixture = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  restorable: true,
  removed: [] as unknown[][],
  restored: [] as unknown[][],
  failRestore: false,
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));
vi.mock("../../../config/release-channel", async (original) => ({
  ...await original<typeof import("../../../config/release-channel")>(),
  isFeatureEnabled: () => false,
}));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => null, useBridgeStatus: () => "connected" }));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({ ...await original<object>(), toast: fixture.toast }));
vi.mock("../../settings/use-settings", async (original) => ({
  ...await original<typeof import("../../settings/use-settings")>(),
  useSettingsLayer: () => ({ layer: { doc: { mcp: { servers: [] } } }, loading: false, error: null }),
}));
vi.mock("../customize-extensions", () => ({ CustomizeExtensionsSection: () => null }));
vi.mock("../../auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated", startBrowserSignIn: async () => ({ ok: true }) }) }));
vi.mock("../../team/team-store", async (original) => ({
  ...await original<typeof import("../../team/team-store")>(),
  useActiveOrganization: () => ({ id: ORG, name: "Acme", slug: "acme", role: "admin", isPersonal: false, logo: null }),
  useTeams: () => ({ me: null, presentation: null, status: "ready", error: null, reload: async () => null }),
}));
vi.mock("../../agent/cloud-failure-navigation", () => ({
  cloudMcpRecoverySnapshot: () => null,
  subscribeCloudMcpRecovery: () => () => {},
  consumeCloudMcpRecovery: () => {},
}));
vi.mock("../mcp-cloud-api", async () => {
  const { KeyedAsyncCache } = await import("../../../shared/lib/keyed-async-cache");
  const cache = new KeyedAsyncCache<Record<string, unknown>[]>(8);
  return {
    cloudMcpCache: cache,
    cloudMcpKey: (organizationId: string, placement = "local") => `key:${organizationId}:${placement}`,
    readCloudMcp: async () => fixture.rows,
    readCloudMcpRepositories: async () => [],
    probeCloudMcp: () => new Promise(() => {}),
    startCloudMcpAuth: () => new Promise(() => {}),
    cancelCloudMcpAuth: async () => {},
    cloudMcpAuthStatus: async () => ({ status: "pending" }),
    saveCloudMcp: vi.fn(),
    // As the real ones: the list is read again after each.
    removeCloudMcp: async (key: string, extension: { id: string }) => {
      fixture.removed.push([key, extension.id]);
      fixture.rows = fixture.rows.filter((row) => row.id !== extension.id);
      cache.invalidate(key);
      return { restorable: fixture.restorable };
    },
    restoreCloudMcp: async (key: string, id: string) => {
      fixture.restored.push([key, id]);
      if (fixture.failRestore) throw new Error("That owner and project already have an MCP server with this name");
      fixture.rows = [...fixture.rows, server(id, "user", "linear")];
      cache.invalidate(key);
      return fixture.rows.at(-1);
    },
    setCloudMcpUse: async () => ({}),
    setCloudMcpUsedIn: async () => ({}),
    setCloudMcpAccountRepository: async () => ({}),
  };
});

const server = (id: string, owner: string, name: string) => ({
  id, kind: "mcp", owner, repository: null, revision: 1, config: { name, transport: "http", url: `https://${name}.example/mcp` },
  secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00Z",
  use: true, usedIn: { excluded: [] }, accountRepositories: [],
});

const { CustomizeRedesign } = await import("../customize/customize-redesign");
const { setSetting } = await import("../../../platform/settings");
const { cloudMcpCache } = await import("../mcp-cloud-api");
const KEY = `key:${ORG}:local`;

let host: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const render = async (view: "user" | "org" = "user") => {
  setSetting(`customize:view:${ORG}`, view);
  await act(async () => root.render(createElement(CustomizeRedesign, { surfaceActive: true })));
  await flush();
  await act(async () => root.render(createElement(CustomizeRedesign, { surfaceActive: true })));
  await flush();
};
const rowButton = (name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button[aria-haspopup='dialog']")].find((button) => button.textContent?.includes(name));
const removeServer = async (name: string) => {
  await act(async () => rowButton(name)!.click());
  const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
  await drawerMenu(dialog, "Remove");
  await flush();
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1200);
  setSetting("customize:selection", { category: "mcp", provider: "zeros" });
  cloudMcpCache.clear();
  fixture.rows = [server(LINEAR, "user", "linear"), server(NOTION, "organization", "notion")];
  fixture.restorable = true;
  fixture.removed = [];
  fixture.restored = [];
  fixture.failRestore = false;
  fixture.toast.mockReset(); fixture.toast.success.mockReset(); fixture.toast.error.mockReset();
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

describe("removing a Zeros server", () => {
  it("removes it at once and offers Undo, which brings it back", async () => {
    await render();
    await removeServer("linear");
    expect(fixture.removed).toEqual([[KEY, LINEAR]]);
    expect(rowButton("linear")).toBeUndefined();
    expect(fixture.toast).toHaveBeenCalledExactlyOnceWith("linear removed from all your computers and cloud chats",
      expect.objectContaining({ duration: 6000, action: expect.objectContaining({ label: "Undo" }) }));
    expect(fixture.toast.success).not.toHaveBeenCalled();
    const [, options] = fixture.toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
    await act(async () => options.action.onClick());
    await flush();
    expect(fixture.restored).toEqual([[KEY, LINEAR]]);
    expect(rowButton("linear")).toBeDefined();
    expect(fixture.toast.error).not.toHaveBeenCalled();
  });

  it("says why Undo could not restore it", async () => {
    await render("org");
    await removeServer("notion");
    fixture.failRestore = true;
    const [, options] = fixture.toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
    await act(async () => options.action.onClick());
    await flush();
    expect(fixture.restored).toEqual([[KEY, NOTION]]);
    expect(fixture.toast.error).toHaveBeenCalledWith("That owner and project already have an MCP server with this name");
  });

  it("offers no Undo when an older Zeros deletes for good", async () => {
    fixture.restorable = false;
    await render();
    await removeServer("linear");
    expect(fixture.removed).toEqual([[KEY, LINEAR]]);
    expect(fixture.toast).not.toHaveBeenCalled();
    expect(fixture.toast.success).toHaveBeenCalledWith("linear removed from all your computers and cloud chats");
  });
});
