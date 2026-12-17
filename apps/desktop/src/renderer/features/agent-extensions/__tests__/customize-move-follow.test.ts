// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mcpComposedCache, mcpGatewayStatusCache } from "../../../state/read-caches";
import { drawerSection } from "./mcp-drawer-helpers";

const ORG = "11111111-1111-4111-8111-111111111111";
const MINE = "22222222-2222-4222-8222-222222222222";
const MOVED = "33333333-3333-4333-8333-333333333333";
const LOCAL_ID = "44444444-4444-4444-8444-444444444444";

const fixture = vi.hoisted(() => ({
  bridge: { executionIdentity: { kind: "local" }, onExecutionIdentityChange: () => () => {}, on: () => () => {} },
  doc: { mcp: { servers: [] as Record<string, unknown>[] } } as Record<string, unknown>,
  rows: [] as Record<string, unknown>[],
  readCloudMcp: null as null | (() => Promise<unknown[]>),
  cloudCalls: [] as string[],
  workspaceOp: vi.fn(),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));
vi.mock("../../../config/release-channel", async (original) => ({
  ...await original<typeof import("../../../config/release-channel")>(),
  isFeatureEnabled: () => false,
}));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => fixture.bridge, useBridgeStatus: () => "connected" }));
vi.mock("../../../platform/bridge/workspace-bridge", async (original) => ({
  ...await original<typeof import("../../../platform/bridge/workspace-bridge")>(),
  bridgeMcpGatewayStatus: async () => ({ running: true, error: null, servers: [] }),
  bridgeMcpResolveComposed: async () => [],
  workspaceOp: fixture.workspaceOp,
}));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({ ...await original<object>(), toast: fixture.toast }));
vi.mock("../../settings/use-settings", async (original) => ({
  ...await original<typeof import("../../settings/use-settings")>(),
  useSettingsLayer: () => ({ layer: { doc: fixture.doc, mcpServersInLocalStore: true }, loading: false, error: null }),
  primeSettingsLayer: (_layer: string, _repoRoot: string | undefined, result: { doc?: Record<string, unknown> }) => { if (result.doc) fixture.doc = result.doc; },
}));
vi.mock("../customize-extensions", () => ({ CustomizeExtensionsSection: () => null }));
vi.mock("../../auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated", startBrowserSignIn: async () => ({ ok: true }) }) }));
vi.mock("../../team/team-store", async (original) => ({
  ...await original<typeof import("../../team/team-store")>(),
  useActiveOrganization: () => ({ id: ORG, name: "Acme", slug: "acme", role: "owner", isPersonal: false, logo: null }),
  useTeams: () => ({ me: null, presentation: null, status: "ready", error: null, reload: async () => null }),
}));
vi.mock("../mcp-cloud-api", async () => {
  const { KeyedAsyncCache } = await import("../../../shared/lib/keyed-async-cache");
  return {
    cloudMcpCache: new KeyedAsyncCache(8),
    cloudMcpKey: (organizationId: string, placement = "local") => `key:${organizationId}:${placement}`,
    readCloudMcp: async () => { fixture.cloudCalls.push("read"); return fixture.readCloudMcp ? fixture.readCloudMcp() : fixture.rows; },
    readCloudMcpRepositories: async () => [],
    probeCloudMcp: () => new Promise(() => {}),
    saveCloudMcp: vi.fn(async () => { fixture.cloudCalls.push("save"); throw new Error("not in this test"); }),
    removeCloudMcp: vi.fn(async (_key: string, extension: { id: string }) => {
      fixture.cloudCalls.push("remove");
      fixture.rows = fixture.rows.filter((row) => row.id !== extension.id);
    }),
  };
});

const { CustomizeRedesign } = await import("../customize/customize-redesign");
const { getSetting, removeSetting, setSetting } = await import("../../../platform/settings");
const { cloudMcpCache } = await import("../mcp-cloud-api");
const { mcpConnectionCache } = await import("../mcp-connection-status");

let host: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const render = async () => {
  await act(async () => root.render(createElement(CustomizeRedesign, { surfaceActive: true })));
  await flush();
};
const viewName = () => host.querySelector("button[aria-label^='Install MCPs for']")!.getAttribute("aria-label");
const rowButton = (name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button[aria-haspopup='dialog']")].find((button) => button.textContent?.includes(name));
const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]');
const storage = () => drawerSection(dialog()!, "Use")!;
const button = (name: string) => [...dialog()!.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
const myself = (id: string, config: Record<string, unknown>, secrets = { env: [] as string[], headers: [] as string[], oauthClientSecret: false }) => ({
  id, kind: "mcp", owner: "user", repository: null, revision: 1, config, secrets, canEdit: true, updatedAt: "2026-01-01T00:00:00Z",
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1200);
  setSetting("customize:selection", { category: "mcp", provider: "zeros" });
  mcpComposedCache.clear();
  mcpGatewayStatusCache.clear();
  mcpConnectionCache.clear();
  cloudMcpCache.clear();
  fixture.doc = { mcp: { servers: [] } };
  fixture.rows = [];
  fixture.readCloudMcp = null;
  fixture.cloudCalls = [];
  fixture.workspaceOp.mockReset();
  fixture.workspaceOp.mockImplementation(async () => ({}));
  fixture.toast.mockReset(); fixture.toast.success.mockReset(); fixture.toast.error.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  removeSetting(`customize:view:${ORG}`);
  removeSetting("customize:moved-to-myself");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("moving a server between This computer and Myself", () => {
  it("follows the server to Myself, keeping its drawer open on the new copy (D80)", async () => {
    setSetting(`customize:view:${ORG}`, "local");
    fixture.doc = { mcp: { servers: [{ credential_id: LOCAL_ID, name: "docs", transport: "http", url: "https://docs.example/mcp" }] } };
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string) => {
      if (op !== "mcp.moveToCloud") return {};
      fixture.rows = [myself(MOVED, { name: "docs", transport: "http", url: "https://docs.example/mcp" })];
      return { path: "/zeros.db", doc: { mcp: { servers: [] } }, removedId: LOCAL_ID, extension: { id: MOVED, revision: 1 }, mcpServersInLocalStore: true };
    });
    await render();
    expect(viewName()).toBe("Install MCPs for This computer");
    await act(async () => rowButton("docs")!.click());
    expect(storage().querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(true);
    await act(async () => storage().querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    let release!: () => void;
    fixture.readCloudMcp = () => new Promise((resolve) => { release = () => resolve(fixture.rows); });
    await act(async () => button("Move to Myself")!.click());
    await flush();
    // Gone from This computer, not yet read back from Zeros: the drawer stays on it.
    expect(rowButton("docs")).toBeUndefined();
    expect(dialog()!.textContent).toContain("docs");
    expect(viewName()).toBe("Install MCPs for This computer");
    await act(async () => release());
    await flush();

    expect(fixture.toast.success).toHaveBeenCalledWith("docs moved to Myself");
    expect(viewName()).toBe("Install MCPs for Myself");
    expect(getSetting(`customize:view:${ORG}`, null)).toBe("user");
    expect(dialog()!.textContent).toContain("docs");
    expect(storage().querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(false);
    expect(rowButton("docs")!.getAttribute("aria-expanded")).toBe("true");
  });

  it("asks for one sign-in for cloud chats after a sign-in server moves to Myself (Cust-MCP-RunsIn #4)", async () => {
    setSetting(`customize:view:${ORG}`, "local");
    const config = { name: "sentry", transport: "http", url: "https://sentry.example/mcp", auth: "oauth" };
    fixture.doc = { mcp: { servers: [{ credential_id: LOCAL_ID, ...config }] } };
    // Another Myself server that was never moved keeps the plain words.
    fixture.rows = [{ ...myself(MINE, { ...config, name: "linear", url: "https://linear.example/mcp" }), oauth: { status: "needs-auth" } }];
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string) => {
      if (op !== "mcp.moveToCloud") return {};
      fixture.rows = [...fixture.rows, { ...myself(MOVED, config), oauth: { status: "needs-auth" } }];
      return { path: "/zeros.db", doc: { mcp: { servers: [] } }, removedId: LOCAL_ID, extension: { id: MOVED, revision: 1 }, mcpServersInLocalStore: true };
    });
    await render();
    await act(async () => rowButton("sentry")!.click());
    await act(async () => storage().querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    await act(async () => button("Move to Myself")!.click());
    await flush();
    expect(viewName()).toBe("Install MCPs for Myself");
    const attention = host.querySelector("[aria-label='Needs attention']")!;
    expect(attention.contains(rowButton("sentry")!)).toBe(true);
    expect(rowButton("sentry")!.textContent).toContain("Sign in once for cloud chats");
    expect(rowButton("linear")!.textContent).toContain("Sign-in needed");

    // It keeps asking after the page closes and opens again, until a sign-in lands.
    await act(async () => root.unmount());
    root = createRoot(host);
    cloudMcpCache.clear();
    await render();
    expect(rowButton("sentry")!.textContent).toContain("Sign in once for cloud chats");
    expect(rowButton("linear")!.textContent).toContain("Sign-in needed");
  });

  it("asks once for cloud chats on the page open when a move lands after the page opened again", async () => {
    setSetting(`customize:view:${ORG}`, "local");
    const config = { name: "sentry", transport: "http", url: "https://sentry.example/mcp", auth: "oauth" };
    fixture.doc = { mcp: { servers: [{ credential_id: LOCAL_ID, ...config }] } };
    let land!: () => void;
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string) => {
      if (op !== "mcp.moveToCloud") return {};
      fixture.rows = [{ ...myself(MOVED, config), oauth: { status: "needs-auth" } }];
      await new Promise<void>((resolve) => { land = resolve; });
      return { path: "/zeros.db", doc: { mcp: { servers: [] } }, removedId: LOCAL_ID, extension: { id: MOVED, revision: 1 }, mcpServersInLocalStore: true };
    });
    await render();
    await act(async () => rowButton("sentry")!.click());
    await act(async () => storage().querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    await act(async () => button("Move to Myself")!.click());
    await flush();
    // The page closes and opens again on Myself before the move replies.
    await act(async () => root.unmount());
    setSetting(`customize:view:${ORG}`, "user");
    root = createRoot(host);
    cloudMcpCache.clear();
    await render();
    expect(rowButton("sentry")!.textContent).toContain("Sign-in needed");
    await act(async () => land());
    await flush();
    expect(rowButton("sentry")!.textContent).toContain("Sign in once for cloud chats");
  });

  it("forgets a moved server once it signs in for cloud chats", async () => {
    setSetting(`customize:view:${ORG}`, "user");
    setSetting("customize:moved-to-myself", [`cloud:${MOVED}`]);
    const config = { name: "sentry", transport: "http", url: "https://sentry.example/mcp", auth: "oauth" };
    fixture.rows = [{ ...myself(MOVED, config), oauth: { status: "connected" } }];
    await render();
    expect(getSetting("customize:moved-to-myself", null)).toEqual([]);
    // Signed out later, it reads as any other server.
    fixture.rows = [{ ...myself(MOVED, config), oauth: { status: "needs-auth" } }];
    await act(async () => root.unmount());
    root = createRoot(host);
    cloudMcpCache.clear();
    await render();
    expect(rowButton("sentry")!.textContent).toContain("Sign-in needed");
  });

  it("asks for the keys again and follows the server to This computer (D76, D80)", async () => {
    setSetting(`customize:view:${ORG}`, "user");
    fixture.rows = [myself(MINE, {
      name: "crm", transport: "http", url: "https://crm.example/mcp", auth: "header", header_name: "X-Key", headers: { "X-Key": "${zeros.secret}" },
    }, { env: [], headers: ["X-Key"], oauthClientSecret: false })];
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string, params: { server: Record<string, unknown> }) => {
      if (op !== "mcp.saveServer") return {};
      const doc = { mcp: { servers: [params.server] } };
      return { path: "/zeros.db", doc, savedId: params.server.credential_id, mcpServersInLocalStore: true };
    });
    await render();
    expect(viewName()).toBe("Install MCPs for Myself");
    await act(async () => rowButton("crm")!.click());
    const box = storage().querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(box.disabled).toBe(false);
    await act(async () => box.click());
    expect(button("Keep on this computer only")!.disabled).toBe(true);
    await type(storage().querySelector<HTMLInputElement>("input[type=password]")!, "key-1");
    fixture.cloudCalls = [];
    await act(async () => button("Keep on this computer only")!.click());
    await flush();

    const save = fixture.workspaceOp.mock.calls.find(([, op]) => op === "mcp.saveServer")!;
    expect(save[2]).toMatchObject({ layer: "user", previous: null, server: { name: "crm", headers: { "X-Key": "${zeros.secret}" } }, secrets: { headers: { "X-Key": "key-1" } } });
    // The copy here is written before Zeros removes its own; nothing secret is read from Zeros.
    expect(fixture.cloudCalls[0]).toBe("remove");
    expect(fixture.cloudCalls).not.toContain("save");
    expect(fixture.toast.success).toHaveBeenCalledWith("crm moved to This computer");
    expect(viewName()).toBe("Install MCPs for This computer");
    expect(dialog()!.textContent).toContain("crm");
    expect(storage().querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(true);
  });

  it("stays and closes the drawer when Myself can't list the moved server yet", async () => {
    setSetting(`customize:view:${ORG}`, "local");
    fixture.doc = { mcp: { servers: [{ credential_id: LOCAL_ID, name: "docs", transport: "http", url: "https://docs.example/mcp" }] } };
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string) => op === "mcp.moveToCloud"
      ? { path: "/zeros.db", doc: { mcp: { servers: [] } }, removedId: LOCAL_ID, extension: { id: MOVED, revision: 1 }, mcpServersInLocalStore: true } : {});
    await render();
    await act(async () => rowButton("docs")!.click());
    fixture.readCloudMcp = async () => { throw new Error("offline"); };
    await act(async () => storage().querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    await act(async () => button("Move to Myself")!.click());
    await flush();

    expect(fixture.toast.success).toHaveBeenCalledWith("docs moved to Myself");
    expect(viewName()).toBe("Install MCPs for This computer");
    expect(dialog()).toBeNull();
  });

  it("asks for a new name when Myself already has one by that name, then moves it as that name (D29)", async () => {
    setSetting(`customize:view:${ORG}`, "local");
    fixture.rows = [myself(MINE, { name: "GitHub", transport: "http", url: "https://api.githubcopilot.com/mcp/" })];
    fixture.doc = { mcp: { servers: [{ credential_id: LOCAL_ID, name: "github", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] }] } };
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string, params: { name?: string }) => {
      if (op !== "mcp.moveToCloud") return {};
      fixture.rows = [...fixture.rows, myself(MOVED, { name: params.name ?? "github", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] })];
      return { path: "/zeros.db", doc: { mcp: { servers: [] } }, removedId: LOCAL_ID, extension: { id: MOVED, revision: 1 }, mcpServersInLocalStore: true };
    });
    await render();
    await act(async () => rowButton("GitHub")!.click());
    await act(async () => storage().querySelector<HTMLInputElement>("input[type=checkbox]")!.click());

    // Not moved as it is: Myself would then have two GitHubs.
    expect(button("Move to Myself")).toBeUndefined();
    expect(storage().textContent).toContain("Myself already has a server named GitHub. Give this one a new name to move it.");
    const field = storage().querySelector<HTMLInputElement>("input[aria-label='New name']")!;
    expect(field.value).toBe("github-local");
    // A name Myself has is refused until it changes.
    await type(field, "github");
    expect(button("Rename and move")!.disabled).toBe(true);
    await type(field, "github-mac");
    await act(async () => button("Rename and move")!.click());
    await flush();

    const moves = fixture.workspaceOp.mock.calls.filter(([, op]) => op === "mcp.moveToCloud");
    expect(moves).toHaveLength(1);
    expect(moves[0]![2]).toMatchObject({ name: "github-mac", previous: { name: "github" } });
    expect(fixture.toast.success).toHaveBeenCalledWith("github-mac moved to Myself");
  });

  it("keeps a command server that runs a file on this Mac here, ticked, with the reason (D77)", async () => {
    setSetting(`customize:view:${ORG}`, "local");
    fixture.doc = { mcp: { servers: [
      { credential_id: LOCAL_ID, name: "fs", transport: "stdio", command: "~/bin/fs-mcp" },
      { name: "files", transport: "stdio", command: "npx", cwd: "/Users/me/files" },
      { name: "remote", transport: "stdio", command: "npx", args: ["files-mcp"] },
    ] } };
    await render();
    const choice = async (name: string) => {
      await act(async () => rowButton(name)!.click());
      const box = storage().querySelector<HTMLInputElement>("input[type=checkbox]");
      // A server that can never move shows a lock in place of the checkbox (Cust-MCP-Repos #2).
      const locked = !!storage().querySelector("[data-mcp-placement-locked]");
      return { checked: box?.checked ?? locked, disabled: box?.disabled ?? locked, locked, text: storage().textContent };
    };
    expect(await choice("fs")).toMatchObject({ locked: true, text: expect.stringContaining("Its command is a file on this Mac.") });
    expect(await choice("files")).toMatchObject({ locked: true, text: expect.stringContaining("Its working folder is on this Mac.") });
    expect(await choice("remote")).toMatchObject({ checked: true, disabled: false, locked: false });
  });
});
