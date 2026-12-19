// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ComposedMcpServerWire } from "../../../platform/bridge/workspace-bridge";
import { mcpComposedCache, mcpGatewayStatusCache, mcpServerLogsCache } from "../../../state/read-caches";
import { drawerMenu, drawerSection } from "./mcp-drawer-helpers";

type Identity = { kind: "local" } | {
  kind: "cloud"; organizationId: string; workspaceId: string; generation: number; authorityEpoch: number; engineInstanceId: string;
};
const fixture = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    listeners,
    bridge: {
      executionIdentity: { kind: "local" } as Identity,
      onExecutionIdentityChange: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      on: () => () => {},
    },
    doc: { mcp: { servers: [] as Record<string, unknown>[] } } as Record<string, unknown>,
    composed: new Map<string, ComposedMcpServerWire[] | Error>(),
    resolveComposed: vi.fn(),
    workspaceOp: vi.fn(),
    auth: { status: "unauthenticated", startBrowserSignIn: vi.fn(async () => ({ ok: true })) },
    inLocalStore: false,
    lastCheck: null as Record<string, unknown> | null,
    logos: null as Record<string, string> | null,
    refreshLayer: vi.fn(),
    toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
    settingsRead: vi.fn(async () => ({ layer: "user", path: "/settings.toml", doc: {}, exists: true })),
    gatewayStatus: vi.fn(async (): Promise<unknown> => ({ running: true, error: null, servers: [] })),
    loadArtwork: vi.fn(async (_source: unknown): Promise<string | null> => null),
    authorize: vi.fn(async (): Promise<unknown> => ({ name: "", url: "", state: "connected", toolCount: 0 })),
    beginAuth: vi.fn(async (): Promise<string> => ""),
    serverLogs: vi.fn(async (): Promise<unknown[]> => []),
  };
});
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => fixture.bridge, useBridgeStatus: () => "connected" }));
vi.mock("../../../platform/bridge/workspace-bridge", async (original) => ({
  ...await original<typeof import("../../../platform/bridge/workspace-bridge")>(),
  bridgeMcpGatewayStatus: fixture.gatewayStatus,
  bridgeMcpResolveComposed: fixture.resolveComposed,
  workspaceOp: fixture.workspaceOp,
  bridgeSettingsRead: fixture.settingsRead,
  bridgeMcpGatewayAuthorize: fixture.authorize,
  bridgeMcpGatewayBeginAuth: fixture.beginAuth,
  bridgeMcpServerLogs: fixture.serverLogs,
}));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...await original<object>(),
  toast: fixture.toast,
}));
vi.mock("../../settings/use-settings", async (original) => ({
  ...await original<typeof import("../../settings/use-settings")>(),
  useSettingsLayer: () => ({ layer: { doc: fixture.doc, ...(fixture.inLocalStore ? { mcpServersInLocalStore: true } : {}),
    ...(fixture.lastCheck ? { mcpServersLastCheck: fixture.lastCheck } : {}),
    ...(fixture.logos ? { mcpServersLogo: fixture.logos } : {}) }, loading: false, error: null, refresh: fixture.refreshLayer }),
}));
vi.mock("../../../platform/native-app-artwork", async (original) => ({
  ...await original<object>(),
  loadToolArtworkImage: fixture.loadArtwork,
}));
vi.mock("../customize-extensions", () => ({ CustomizeExtensionsSection: () => null }));
vi.mock("../../auth/use-auth", () => ({ useAuth: () => fixture.auth }));

const { CustomizeRedesign, localProjects, moveRowFocus } = await import("../customize/customize-redesign");
const { mcpConnectionCache } = await import("../mcp-connection-status");
const { removeSetting, setSetting } = await import("../../../platform/settings");
const { mcpLogoStore, MCP_LOGO_STORAGE_KEY } = await import("../customize/mcp-logo-cache");
const { mcpLogoIdentity } = await import("../customize/mcp-logo-catalog");
const { mcpCustomLogos, MCP_CUSTOM_LOGOS_KEY } = await import("../customize/mcp-custom-logos");
const { pngLogo } = await import("./mcp-custom-logo-fixture");

const CLOUD_B: Identity = {
  kind: "cloud", organizationId: "org-b", workspaceId: "ws-b", generation: 1, authorityEpoch: 1, engineInstanceId: "engine-b",
};
const inherited = (url: string): ComposedMcpServerWire[] => [{ name: "shared", transport: "http", url, source: "managed" }];

let host: HTMLDivElement;
let root: Root;

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const render = async (surfaceActive = true) => {
  await act(async () => root.render(createElement(CustomizeRedesign, { surfaceActive })));
  await flush();
};
const switchOwner = async (identity: Identity) => {
  fixture.bridge.executionIdentity = identity;
  await act(async () => { for (const listener of fixture.listeners) listener(); });
  await flush();
};
const rowButton = (name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button[aria-haspopup='dialog']")].find((button) => button.textContent?.includes(name));
const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]');

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1200);
  mcpComposedCache.clear();
  mcpGatewayStatusCache.clear();
  mcpServerLogsCache.clear();
  fixture.serverLogs.mockReset();
  fixture.serverLogs.mockImplementation(async () => []);
  fixture.listeners.clear();
  fixture.bridge.executionIdentity = { kind: "local" };
  fixture.doc = { mcp: { servers: [{ name: "docs", transport: "http", url: "https://docs.example/mcp" }] } };
  fixture.composed = new Map([["local:sidecar", inherited("https://a.example/mcp")], ["cloud", inherited("https://b.example/mcp")]]);
  fixture.resolveComposed.mockReset();
  fixture.workspaceOp.mockReset();
  fixture.inLocalStore = false;
  fixture.lastCheck = null;
  fixture.logos = null;
  fixture.refreshLayer.mockReset();
  fixture.authorize.mockClear();
  fixture.toast.mockReset(); fixture.toast.success.mockReset(); fixture.toast.error.mockReset();
  fixture.settingsRead.mockClear();
  fixture.gatewayStatus.mockReset();
  fixture.gatewayStatus.mockImplementation(async () => ({ running: true, error: null, servers: [] }));
  fixture.loadArtwork.mockReset();
  fixture.loadArtwork.mockImplementation(async () => null);
  mcpConnectionCache.clear();
  fixture.resolveComposed.mockImplementation(async (bridge: typeof fixture.bridge) => {
    const rows = fixture.composed.get(bridge.executionIdentity.kind === "local" ? "local:sidecar" : "cloud");
    if (rows instanceof Error) throw rows;
    return rows ?? [];
  });
  removeSetting(MCP_LOGO_STORAGE_KEY);
  mcpLogoStore.reload();
  removeSetting(MCP_CUSTOM_LOGOS_KEY);
  mcpCustomLogos.reload();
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

describe("the Customize redesign", () => {
  it("keeps the open drawer and inherited rows with their owner across A → B → A", async () => {
    await render();
    await act(async () => rowButton("shared")!.click());
    expect(dialog()!.textContent).toContain("a.example/mcp");

    // B lists a server with the same name and source; it does not open.
    await switchOwner(CLOUD_B);
    expect(dialog()).toBeNull();
    expect(rowButton("shared")!.getAttribute("aria-expanded")).toBe("false");
    await act(async () => rowButton("shared")!.click());
    expect(dialog()!.textContent).toContain("b.example/mcp");
    expect(dialog()!.textContent).not.toContain("a.example/mcp");

    // Back in A, A's confirmed rows return at once and B's drawer stays with B.
    const calls = fixture.resolveComposed.mock.calls.length;
    fixture.bridge.executionIdentity = { kind: "local" };
    await act(async () => { for (const listener of fixture.listeners) listener(); });
    expect(dialog()).toBeNull();
    expect(rowButton("shared")).toBeDefined();
    await flush();
    expect(fixture.resolveComposed.mock.calls.length).toBe(calls);
    await act(async () => rowButton("shared")!.click());
    expect(dialog()!.textContent).toContain("a.example/mcp");
  });

  it("shows each server's cached logo on first render, a letter tile otherwise, in every owner", async () => {
    const logo = "data:image/png;base64,AAAA";
    setSetting(MCP_LOGO_STORAGE_KEY, { v: 1, entries: { [mcpLogoIdentity({ name: "docs", transport: "http", url: "https://docs.example/mcp" }).key!]: { src: logo, from: null, tried: [], at: Date.now() } } });
    mcpLogoStore.reload();
    await render();
    const image = (name: string) => rowButton(name)!.querySelector("img")?.getAttribute("src") ?? null;
    const tile = (name: string) => rowButton(name)!.querySelector("[data-mcp-letter-tile]")?.textContent ?? null;
    expect(image("docs")).toBe(logo);
    expect(tile("shared")).toBe("S");
    // The logo is decorative: the row's name stays its accessible name.
    expect(rowButton("docs")!.querySelector("img")!.getAttribute("alt")).toBe("");

    await act(async () => rowButton("docs")!.click());
    expect(dialog()!.querySelector("header img")?.getAttribute("src")).toBe(logo);

    // The cache is keyed by the server's address, not its owner: B's rows
    // read the same cache, and A's logo is still there on return.
    await switchOwner(CLOUD_B);
    expect(image("docs")).toBe(logo);
    expect(tile("shared")).toBe("S");
    await switchOwner({ kind: "local" });
    expect(image("docs")).toBe(logo);
  });

  it("shows a This computer server's chosen logo, keeps it for chats, and resets it on its own (Cust-MCP-Add-flows #2)", async () => {
    fixture.inLocalStore = true;
    fixture.logos = { docs: pngLogo() };
    fixture.workspaceOp.mockImplementation(async () => ({ path: "/settings.toml", doc: fixture.doc, mcpServersInLocalStore: true }));
    await render();
    expect(rowButton("docs")!.querySelector("img")?.getAttribute("src")).toBe(pngLogo());
    // Chats and approval cards find it by name.
    expect(mcpCustomLogos.forName("docs")).toBe(pngLogo());

    await act(async () => rowButton("docs")!.click());
    expect(dialog()!.querySelector("header img")?.getAttribute("src")).toBe(pngLogo());
    await drawerMenu(dialog()!, "Edit");
    const button = (label: string) => [...dialog()!.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
    await act(async () => button("Reset")!.click());
    await act(async () => button("Save")!.click());
    await flush();
    // Only the logo is written: the server itself is left as it was.
    expect(fixture.workspaceOp.mock.calls.map((call) => call[1])).toEqual(["mcp.setLogo"]);
    expect(fixture.workspaceOp).toHaveBeenCalledWith(fixture.bridge, "mcp.setLogo", { layer: "user", name: "docs", logo: null });
  });

  it("offers no logo change while This computer's servers are in the settings file", async () => {
    await render();
    await act(async () => rowButton("docs")!.click());
    await drawerMenu(dialog()!, "Edit");
    expect(dialog()!.querySelector("input[type='file']")).toBeNull();
  });

  it("waits for the gateway's reported icons, then tries the host favicon when that read fails", async () => {
    const logo = "data:image/png;base64,AAAA";
    vi.stubGlobal("Image", class { src = ""; naturalWidth = 16; naturalHeight = 16; decode = async () => {}; });
    let fail!: (error: Error) => void;
    fixture.gatewayStatus.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    fixture.loadArtwork.mockImplementation(async (url) => (url === "https://mcp.custom.example/favicon.ico" ? logo : null));
    fixture.doc = { mcp: { servers: [{ name: "custom", transport: "http", url: "https://mcp.custom.example/mcp", auth: "oauth" }] } };
    await render();
    expect(fixture.loadArtwork).not.toHaveBeenCalledWith("https://mcp.custom.example/favicon.ico");
    expect(rowButton("custom")!.querySelector("[data-mcp-letter-tile]")?.textContent).toBe("C");

    await act(async () => fail(new Error("Gateway unavailable")));
    await flush();
    expect(fixture.loadArtwork).toHaveBeenCalledWith("https://mcp.custom.example/favicon.ico");
    expect(rowButton("custom")!.querySelector("img")?.getAttribute("src")).toBe(logo);
  });

  it("removes a This computer server at once and offers Undo when the local store keeps it", async () => {
    fixture.inLocalStore = true;
    fixture.doc = { mcp: { servers: [{ credential_id: "docs-id", name: "docs", transport: "http", url: "https://docs.example/mcp" }] } };
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string) =>
      op === "mcp.deleteServer" ? { path: "/settings.toml", doc: { mcp: { servers: [] } }, removedId: "docs-id" } : {});
    await render();
    await act(async () => rowButton("docs")!.click());
    await drawerMenu(dialog()!, "Remove");
    await flush();
    expect(fixture.workspaceOp).toHaveBeenCalledWith(fixture.bridge, "mcp.deleteServer", expect.objectContaining({ layer: "user" }));
    expect(fixture.toast).toHaveBeenCalledWith("docs removed from this computer", expect.objectContaining({ duration: 6000, action: expect.objectContaining({ label: "Undo" }) }));
    const [, options] = fixture.toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
    await act(async () => options.action.onClick());
    await flush();
    expect(fixture.workspaceOp).toHaveBeenCalledWith(fixture.bridge, "mcp.restoreServer", { id: "docs-id" });
    expect(fixture.settingsRead).toHaveBeenCalledWith(fixture.bridge, "user", undefined);
  });

  it("removes without Undo when the settings file still holds This computer's servers", async () => {
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string) =>
      op === "mcp.deleteServer" ? { path: "/settings.toml", doc: { mcp: { servers: [] } } } : {});
    await render();
    await act(async () => rowButton("docs")!.click());
    expect(drawerSection(dialog()!, "Use")!.querySelector("input[type=checkbox]")).toBeNull();
    await drawerMenu(dialog()!, "Remove");
    await flush();
    expect(fixture.toast).not.toHaveBeenCalled();
    expect(fixture.toast.success).toHaveBeenCalledWith("docs removed from this computer");
  });

  it("shows This computer only, locked until signed in to Zeros", async () => {
    fixture.inLocalStore = true;
    await render();
    await act(async () => rowButton("docs")!.click());
    const storage = drawerSection(dialog()!, "Use")!;
    expect(storage.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(true);
    expect(storage.querySelector<HTMLInputElement>("input[type=checkbox]")!.disabled).toBe(true);
    expect(storage.textContent).toContain("Sign in to Zeros to store it there.");
  });

  it("lists a managed server inside Servers, with who sets it and a Managed pill (Cust-MCP-Repos #3)", async () => {
    await render();
    const servers = host.querySelector("[aria-label='Servers']")!;
    expect(servers.contains(rowButton("shared")!)).toBe(true);
    expect(host.querySelector("[aria-label='Managed']")).toBeNull();
    expect(rowButton("shared")!.textContent).toContain("Set by this computer’s admin profile");
    const pill = rowButton("shared")!.parentElement!.querySelector("[data-mcp-managed]")!;
    expect(pill.textContent).toBe("Managed");
    expect(pill.querySelector("svg")).not.toBeNull();
    expect(rowButton("shared")!.parentElement!.querySelector('[role="switch"]')).toBeNull();
  });

  it("signs in without a browser in a dialog that says the engine can't open one (Cust-MCP-Signin #2)", async () => {
    fixture.doc = { mcp: { servers: [{ name: "figma", transport: "http", url: "https://figma.example/mcp", auth: "oauth" }] } };
    fixture.authorize.mockRejectedValueOnce(Object.assign(new Error("Not allowed"), { code: "REMOTE_OP_NOT_ALLOWED" }));
    fixture.beginAuth.mockResolvedValueOnce("https://figma.example/authorize?x=1");
    await render();
    await act(async () => rowButton("figma")!.click());
    await act(async () => [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Sign in")!.click());
    await flush();
    const modal = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find((node) => node.textContent?.includes("Sign in to figma"))!;
    expect(modal.textContent).toContain("This engine can’t open a browser. Open this link on any device, then paste the code or the page’s address.");
    expect(dialog()!.textContent).toContain("Waiting for the code…");
    expect(dialog()!.querySelector("[data-mcp-no-browser]")).toBeNull();
  });

  it("shows a failed inherited read instead of swallowing it", async () => {
    fixture.composed.set("local:sidecar", new Error("offline"));
    await render();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Couldn’t load inherited servers.");
    expect(rowButton("docs")).toBeDefined();
  });

  it("closes the drawer when its server vanishes and moves focus to the page heading", async () => {
    await render();
    await act(async () => rowButton("docs")!.click());
    expect(dialog()).not.toBeNull();
    // Focus lands on the drawer's first control, as the Keyboard frame shows.
    expect(dialog()!.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.tagName).toBe("BUTTON");

    fixture.doc = { mcp: { servers: [{ name: "other", transport: "http", url: "https://other.example/mcp" }] } };
    await render();
    expect(dialog()).toBeNull();
    expect(document.activeElement?.tagName).toBe("H1");
    expect(document.activeElement?.textContent).toBe("Customize");

    // A server added later with the same name does not reopen the drawer.
    fixture.doc = { mcp: { servers: [{ name: "docs", transport: "http", url: "https://docs.example/mcp" }] } };
    await render();
    expect(dialog()).toBeNull();
  });

  it("a hidden page reads nothing and its drawer takes no focus", async () => {
    await render(false);
    expect(fixture.resolveComposed).not.toHaveBeenCalled();
    await render(true);
    await act(async () => rowButton("docs")!.click());
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    await render(false);
    expect(document.activeElement).toBe(outside);
    await act(async () => {
      outside.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(dialog()).not.toBeNull();
    outside.remove();
  });

  it("signed out, Myself asks to sign in while This computer keeps working", async () => {
    setSetting("customize:selection", { category: "mcp", provider: "zeros" });
    setSetting("customize:view:local", "user");
    try {
      await render();
      expect(host.querySelector("[data-customize-signed-out]")).not.toBeNull();
      // The lock sits in a tile (Cust-MCP-Scope-2 #2).
      expect(host.querySelector("[data-customize-signed-out] [data-empty-state-tile]")).not.toBeNull();
      expect(rowButton("docs")).toBeUndefined();
      const signIn = [...host.querySelectorAll("button")].find((button) => button.textContent === "Sign in")!;
      await act(async () => signIn.click());
      expect(fixture.auth.startBrowserSignIn).toHaveBeenCalled();
    } finally {
      removeSetting("customize:view:local");
    }
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
    expect(host.querySelector("[data-customize-signed-out]")).toBeNull();
    expect(rowButton("docs")).toBeDefined();
  });

  it("lists why This computer's sign-ins can't be used, and Fix opens the client identity with the loopback callback (D33)", async () => {
    fixture.doc = { mcp: { servers: [
      { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth" },
      { name: "sentry", transport: "http", url: "https://sentry.example/mcp", auth: "oauth" },
    ] } };
    fixture.gatewayStatus.mockImplementation(async () => ({ running: true, error: null, callbackUrl: "http://127.0.0.1:4100/callback", servers: [
      { name: "notion", url: "https://notion.example/mcp", state: "needs-auth", toolCount: 0, reason: "client" },
      { name: "sentry", url: "https://sentry.example/mcp", state: "needs-auth", toolCount: 0, reason: "expired" },
    ] }));
    await render();
    expect(rowButton("notion")!.textContent).toContain("Needs a client identity");
    expect(rowButton("sentry")!.textContent).toContain("Sign-in expired");
    const sentryRow = rowButton("sentry")!.closest("li") ?? rowButton("sentry")!.parentElement!;
    expect([...sentryRow.querySelectorAll("button")].map((button) => button.textContent)).toContain("Sign in");
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-label='Fix notion']")!.click());
    const fix = drawerSection(dialog()!, "Advanced client identity")!;
    expect(fix.querySelector("[data-mcp-callback-url]")!.getAttribute("title")).toBe("http://127.0.0.1:4100/callback");
  });

  it("moves between server rows with the arrow keys, Home and End", async () => {
    await render();
    const docs = rowButton("docs")!, shared = rowButton("shared")!;
    docs.focus();
    const key = (target: HTMLElement, name: string) => act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    });
    await key(docs, "ArrowDown");
    expect(document.activeElement).toBe(shared);
    await key(shared, "ArrowDown");
    expect(document.activeElement).toBe(shared);
    await key(shared, "Home");
    expect(document.activeElement).toBe(docs);
    await key(docs, "End");
    expect(document.activeElement).toBe(shared);
    await key(shared, "ArrowUp");
    expect(document.activeElement).toBe(docs);
    // Other keys are left alone.
    expect(moveRowFocus(host, docs, "a")).toBeNull();
  });

  it("offers no check for a command server: the engine's check never runs a command (Cust-MCP-Repos #2)", async () => {
    fixture.doc = { mcp: { servers: [{ name: "files", transport: "stdio", command: "npx", args: ["files-mcp"] }] } };
    await render();
    await act(async () => rowButton("files")!.click());
    expect([...dialog()!.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Check connection");
    expect(drawerSection(dialog()!, "Tools")).toBeUndefined();
    expect(drawerSection(dialog()!, "Command")!.textContent).toContain("npx files-mcp");
  });

  it("checks a This computer server through the Mac engine and lists its tools", async () => {
    fixture.doc = { mcp: { servers: [{ name: "files", transport: "http", url: "https://files.example/mcp" }] } };
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string) => op === "mcp.probe"
      ? { status: "connected", toolCount: 2, tools: ["read_file", "write_file"], stages: [] } : {});
    await render();
    await act(async () => rowButton("files")!.click());
    const check = [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Check connection")!;
    await act(async () => check.click());
    await flush();
    const probe = fixture.workspaceOp.mock.calls.find(([, op]) => op === "mcp.probe")!;
    // No workspace, cwd or cloud key: the runtime sends it to the Mac engine.
    expect(probe[0]).toBe(fixture.bridge);
    expect(Object.keys(probe[2] as object).sort()).toEqual(["requestId", "secrets", "server"]);
    expect(dialog()!.textContent).toContain("2 tools");
    expect([...dialog()!.querySelectorAll("li")].map((item) => item.textContent?.slice(0, 9))).toEqual(["Read file", "Write fil"]);
  });

  // Arun, 17 Dec: FLORA said "Sign-in needed" after Check connection, with no way to sign in.
  const FLORA = { credential_id: "flora-id", name: "FLORA", transport: "http", url: "https://agents.flora.ai/mcp" };
  const saveSwitchesToSignIn = () => fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string, params: { server?: Record<string, unknown> }) => {
    if (op === "mcp.probe") return { status: "needs-auth", stages: [{ stage: "validation", status: "passed" }, { stage: "transport", status: "passed" }, { stage: "initialize", status: "needs-auth" }] };
    if (op === "mcp.saveServer") {
      fixture.doc = { mcp: { servers: [params.server] } };
      fixture.lastCheck = null;
      return { path: "/settings.toml", doc: fixture.doc };
    }
    return {};
  });

  it("signs in a This computer server whose check says it needs sign-in, switching it to sign-in first", async () => {
    fixture.inLocalStore = true;
    fixture.doc = { mcp: { servers: [FLORA] } };
    saveSwitchesToSignIn();
    await render();
    await act(async () => rowButton("FLORA")!.click());
    await act(async () => [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Check connection")!.click());
    await flush();
    // The check is kept by the engine: the list reads it again.
    expect(fixture.refreshLayer).toHaveBeenCalled();
    const status = drawerSection(dialog()!, "Status")!;
    expect(status.textContent).toContain("Sign-in needed");
    await act(async () => [...status.querySelectorAll("button")].find((button) => button.textContent === "Sign in")!.click());
    await flush();
    const save = fixture.workspaceOp.mock.calls.find(([, op]) => op === "mcp.saveServer")!;
    expect(save[2]).toMatchObject({ layer: "user", previous: FLORA, server: { ...FLORA, auth: "oauth" } });
    expect(fixture.toast.success).not.toHaveBeenCalledWith("MCP server saved");
    await render();
    expect(fixture.authorize).toHaveBeenCalledWith(fixture.bridge, "FLORA", undefined, undefined);
  });

  it("shows a This computer server's last check after a restart, with Sign in on its row", async () => {
    fixture.inLocalStore = true;
    fixture.doc = { mcp: { servers: [FLORA] } };
    fixture.lastCheck = { flora: { status: "needs-auth", checkedAt: "2026-12-17T05:00:00Z" } };
    saveSwitchesToSignIn();
    await render();
    expect(rowButton("FLORA")!.textContent).toContain("Sign-in needed");
    expect(fixture.workspaceOp.mock.calls.some(([, op]) => op === "mcp.probe")).toBe(false);
    await act(async () => rowButton("FLORA")!.click());
    expect(dialog()!.querySelector("[data-mcp-status]")!.textContent).toBe("Not signed in");
    const rowEnd = rowButton("FLORA")!.parentElement!;
    await act(async () => [...rowEnd.querySelectorAll("button")].find((button) => button.textContent === "Sign in")!.click());
    await flush();
    expect(fixture.workspaceOp.mock.calls.find(([, op]) => op === "mcp.saveServer")![2]).toMatchObject({ server: { ...FLORA, auth: "oauth" } });
    await render();
    expect(fixture.authorize).toHaveBeenCalledWith(fixture.bridge, "FLORA", undefined, undefined);
    // Signed in, the old answer is gone: the gateway reports it from now on.
    expect(rowButton("FLORA")!.textContent).not.toContain("Sign-in needed");
  });

  it("Retry on a command server that couldn't start runs its saved command once, then reads its status again", async () => {
    fixture.doc = { mcp: { servers: [{ name: "notes", transport: "stdio", command: "notes-mcp" }] } };
    const failure = { at: "2026-12-17T18:00:00.000Z", detail: "The command exited with code 1.", lines: ["missing module"] };
    fixture.serverLogs.mockImplementation(async () => [{ name: "notes", failure }]);
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string) => op === "mcp.runCommand"
      ? { status: "connected", toolCount: 2, tools: ["search", "write"], stages: [] } : {});
    await render();
    await act(async () => rowButton("notes")!.click());
    const retry = () => [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Retry");
    expect(dialog()!.textContent).toContain("The command exited with code 1.");
    const reads = fixture.serverLogs.mock.calls.length;
    fixture.serverLogs.mockImplementation(async () => []);
    await act(async () => retry()!.click());
    await flush();
    const call = fixture.workspaceOp.mock.calls.find(([, op]) => op === "mcp.runCommand")!;
    // By name only: the engine runs the saved command, never one the page sends.
    expect(call[2]).toEqual({ requestId: expect.any(String), name: "notes", command: "notes-mcp", args: [] });
    expect(fixture.workspaceOp.mock.calls.some(([, op]) => op === "mcp.probe")).toBe(false);
    expect(fixture.toast.success).toHaveBeenCalledWith("Started · 2 tools");
    expect(fixture.serverLogs.mock.calls.length).toBeGreaterThan(reads);
    expect(dialog()!.textContent).not.toContain("The command exited with code 1.");
    expect(retry()).toBeUndefined();
  });

  it("Retry on a command server's row runs its saved command too", async () => {
    fixture.doc = { mcp: { servers: [{ name: "notes", transport: "stdio", command: "notes-mcp", args: ["--stdio"] }] } };
    fixture.serverLogs.mockImplementation(async () => [{ name: "notes", failure: { at: "2026-12-17T18:00:00.000Z", detail: "The command exited with code 1.", lines: [] } }]);
    fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string) => op === "mcp.runCommand"
      ? { status: "failed", stages: [] } : {});
    await render();
    const rowEnd = rowButton("notes")!.parentElement!;
    await act(async () => [...rowEnd.querySelectorAll("button")].find((button) => button.textContent === "Retry")!.click());
    await flush();
    expect(fixture.workspaceOp.mock.calls.find(([, op]) => op === "mcp.runCommand")?.[2]).toMatchObject({ name: "notes", command: "notes-mcp", args: ["--stdio"] });
    expect(fixture.toast.success).not.toHaveBeenCalled();
  });

  it("drops a check reply that arrives after the engine connection changed", async () => {
    fixture.doc = { mcp: { servers: [{ name: "files", transport: "http", url: "https://files.example/mcp" }] } };
    let reply!: (value: unknown) => void;
    fixture.workspaceOp.mockImplementation((_bridge: unknown, op: string) => op === "mcp.probe" ? new Promise((resolve) => { reply = resolve; }) : Promise.resolve({}));
    await render();
    await act(async () => rowButton("files")!.click());
    await act(async () => [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Check connection")!.click());
    await switchOwner(CLOUD_B);
    await act(async () => reply({ status: "connected", toolCount: 1, tools: ["stale"], stages: [] }));
    await switchOwner({ kind: "local" });
    expect(fixture.workspaceOp.mock.calls.some(([, op]) => op === "mcp.cancelProbe")).toBe(true);
    await act(async () => rowButton("files")!.click());
    expect(dialog()!.textContent).not.toContain("stale");
  });

  it("says once, as an error, that the tool gateway can't start, with a dot on each paused row (Cust-MCP-Page-states #3)", async () => {
    fixture.doc = { mcp: { servers: [
      { name: "postgres", transport: "http", url: "https://pg.example/mcp", auth: "oauth" },
      { name: "playwright", command: "npx", enabled: false },
    ] } };
    fixture.gatewayStatus.mockImplementation(async () => ({ running: false, error: "spawn failed", servers: [] }));
    await render();
    await flush();
    const alert = host.querySelector<HTMLElement>("[role='alert'][data-slot='message-row']")!;
    expect(alert.getAttribute("data-tone")).toBe("error");
    expect(alert.textContent).toContain("Zeros couldn’t start the tool gateway on this computer");
    expect(alert.textContent).not.toContain("computer.");
    const dot = (name: string) => rowButton(name)!.querySelector("span[aria-hidden='true'].rounded-full");
    expect(rowButton("postgres")!.textContent).toContain("Paused on this computer");
    expect(dot("postgres")!.className).toContain("bg-yellow-text");
    // An off row has the grey dot (G1).
    expect(dot("playwright")!.className).toContain("bg-fg3");
  });

  it("names a gateway that couldn't start even with only command servers (Cust-MCP-Page-states #3)", async () => {
    fixture.doc = { mcp: { servers: [{ name: "postgres", command: "npx" }, { name: "playwright", command: "npx", enabled: false }] } };
    fixture.gatewayStatus.mockImplementation(async () => ({ running: false, error: "spawn failed", servers: [] }));
    await render();
    await flush();
    expect(host.querySelector("[role='alert'][data-slot='message-row']")!.textContent).toContain("Zeros couldn’t start the tool gateway on this computer");
  });

  it("lists only repositories with a checkout on this computer", () => {
    expect(localProjects([{ repoRoot: "/repos/app" }, { repoRoot: "cloud://org/ws" }]).map((project) => project.repoRoot)).toEqual(["/repos/app"]);
  });
});
