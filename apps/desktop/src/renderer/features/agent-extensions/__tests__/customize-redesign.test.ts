// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ComposedMcpServerWire } from "../../../platform/bridge/workspace-bridge";
import { mcpComposedCache, mcpGatewayStatusCache } from "../../../state/read-caches";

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
    },
    doc: { mcp: { servers: [] as Record<string, unknown>[] } } as Record<string, unknown>,
    composed: new Map<string, ComposedMcpServerWire[] | Error>(),
    resolveComposed: vi.fn(),
    auth: { status: "unauthenticated", startBrowserSignIn: vi.fn(async () => ({ ok: true })) },
  };
});
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => fixture.bridge }));
vi.mock("../../../platform/bridge/workspace-bridge", async (original) => ({
  ...await original<typeof import("../../../platform/bridge/workspace-bridge")>(),
  bridgeMcpGatewayStatus: async () => ({ running: true, error: null, servers: [] }),
  bridgeMcpResolveComposed: fixture.resolveComposed,
}));
vi.mock("../../settings/use-settings", async (original) => ({
  ...await original<typeof import("../../settings/use-settings")>(),
  useSettingsLayer: () => ({ layer: { doc: fixture.doc }, loading: false, error: null }),
}));
vi.mock("../customize-extensions", () => ({ CustomizeExtensionsSection: () => null }));
vi.mock("../../auth/use-auth", () => ({ useAuth: () => fixture.auth }));

const { CustomizeRedesign } = await import("../customize/customize-redesign");
const { removeSetting, setSetting } = await import("../../../platform/settings");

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
  fixture.listeners.clear();
  fixture.bridge.executionIdentity = { kind: "local" };
  fixture.doc = { mcp: { servers: [{ name: "docs", transport: "http", url: "https://docs.example/mcp" }] } };
  fixture.composed = new Map([["local:sidecar", inherited("https://a.example/mcp")], ["cloud", inherited("https://b.example/mcp")]]);
  fixture.resolveComposed.mockReset();
  fixture.resolveComposed.mockImplementation(async (bridge: typeof fixture.bridge) => {
    const rows = fixture.composed.get(bridge.executionIdentity.kind === "local" ? "local:sidecar" : "cloud");
    if (rows instanceof Error) throw rows;
    return rows ?? [];
  });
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
    expect(dialog()!.textContent).toContain("https://a.example/mcp");

    // B lists a server with the same name and source; it does not open.
    await switchOwner(CLOUD_B);
    expect(dialog()).toBeNull();
    expect(rowButton("shared")!.getAttribute("aria-expanded")).toBe("false");
    await act(async () => rowButton("shared")!.click());
    expect(dialog()!.textContent).toContain("https://b.example/mcp");
    expect(dialog()!.textContent).not.toContain("https://a.example/mcp");

    // Back in A, A's confirmed rows return at once and B's drawer stays with B.
    const calls = fixture.resolveComposed.mock.calls.length;
    fixture.bridge.executionIdentity = { kind: "local" };
    await act(async () => { for (const listener of fixture.listeners) listener(); });
    expect(dialog()).toBeNull();
    expect(rowButton("shared")).toBeDefined();
    await flush();
    expect(fixture.resolveComposed.mock.calls.length).toBe(calls);
    await act(async () => rowButton("shared")!.click());
    expect(dialog()!.textContent).toContain("https://a.example/mcp");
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
    expect(document.activeElement?.tagName).toBe("H2");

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
});
