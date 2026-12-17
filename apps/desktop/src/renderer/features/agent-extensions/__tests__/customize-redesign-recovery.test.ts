// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drawerSection, openUsedIn } from "./mcp-drawer-helpers";

const ORG = "11111111-1111-4111-8111-111111111111";
const SERVER = "66666666-6666-4666-8666-666666666666";

const fixture = vi.hoisted(() => ({
  recovery: null as null | { id: string; serverId: string; organizationId: string },
  listeners: new Set<() => void>(),
  consumed: [] as string[],
  rows: [] as unknown[],
  authStarts: 0,
  role: "member",
  authStatus: "authenticated",
  features: new Set<string>(),
  readCloudMcp: null as null | ((key: string) => Promise<unknown[]>),
  repositories: (async () => []) as (key: string) => Promise<{ value: string; label: string; id?: string }[]>,
  save: null as null | ((key: string, input: { id: string; usedIn?: unknown }) => Promise<unknown>),
  probe: null as null | ((...args: unknown[]) => Promise<unknown>),
  saves: [] as string[],
  saved: [] as unknown[],
  choices: [] as unknown[][],
  failRequired: false,
  usedIn: null as null | ((...args: unknown[]) => Promise<unknown>),
  removal: null as null | { removedAt: string; removedBy: { you: boolean; name: string | null } | null },
  removalReads: [] as unknown[][],
}));
vi.mock("../../../config/release-channel", async (original) => ({
  ...await original<typeof import("../../../config/release-channel")>(),
  isFeatureEnabled: (feature: string) => fixture.features.has(feature),
}));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => null, useBridgeStatus: () => "connected" }));
vi.mock("../../settings/use-settings", async (original) => ({
  ...await original<typeof import("../../settings/use-settings")>(),
  useSettingsLayer: () => ({ layer: { doc: {} }, loading: false, error: null }),
}));
vi.mock("../customize-extensions", () => ({ CustomizeExtensionsSection: () => null }));
vi.mock("../../auth/use-auth", () => ({ useAuth: () => ({ status: fixture.authStatus, startBrowserSignIn: async () => ({ ok: true }) }) }));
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
    cloudMcpKey: (organizationId: string, placement = "local") => `key:${organizationId}:${placement}`,
    readCloudMcp: async (key: string) => fixture.readCloudMcp ? fixture.readCloudMcp(key) : fixture.rows,
    readCloudMcpRepositories: (key: string) => fixture.repositories(key),
    probeCloudMcp: (...args: unknown[]) => fixture.probe ? fixture.probe(...args) : new Promise(() => {}),
    startCloudMcpAuth: () => { fixture.authStarts++; return new Promise(() => {}); },
    cancelCloudMcpAuth: async () => {},
    cloudMcpAuthStatus: async () => ({ status: "pending" }),
    saveCloudMcp: vi.fn(async (key: string, input: { id: string }) => {
      fixture.saves.push(key); fixture.saved.push(input);
      return fixture.save ? fixture.save(key, input) : { ...(fixture.rows[0] as object), id: input.id };
    }),
    removeCloudMcp: vi.fn(),
    readCloudMcpRemoval: async (...args: unknown[]) => {
      fixture.removalReads.push(args);
      if (!fixture.removal) throw new Error("Not found");
      return fixture.removal;
    },
    setCloudMcpUse: async (...args: unknown[]) => { fixture.choices.push(["use", ...args]); return {}; },
    setCloudMcpUsedIn: async (...args: unknown[]) => { fixture.choices.push(["used-in", ...args]); return fixture.usedIn ? fixture.usedIn(...args) : {}; },
    setCloudMcpRequired: async (...args: unknown[]) => {
      fixture.choices.push(["required", ...args]);
      if (fixture.failRequired) throw new Error("Couldn’t reach Zeros.");
      return {};
    },
    setCloudMcpAccountRepository: async (...args: unknown[]) => { fixture.choices.push(["account", ...args]); return {}; },
    setCloudMcpMemberToolRules: async (...args: unknown[]) => { fixture.choices.push(["tool-rules", ...args]); return args[2]; },
  };
});

const { CustomizeRedesign } = await import("../customize/customize-redesign");
const { getSetting, removeSetting, setSetting } = await import("../../../platform/settings");
const { cloudMcpCache } = await import("../mcp-cloud-api");
const { mcpConnectionCache, mcpConnectionKey, rememberMcpConnection } = await import("../mcp-connection-status");
const { cloudRepositoriesCache } = await import("../customize/mcp-view-sources");
const KEY = `key:${ORG}:local`;
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });

let host: HTMLDivElement;
let root: Root;
const render = async () => {
  await act(async () => root.render(createElement(CustomizeRedesign, { surfaceActive: true })));
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The owner select scrolls its picked option into view.
  Element.prototype.scrollIntoView ??= () => {};
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1200);
  setSetting("customize:selection", { category: "skills", provider: "zeros" });
  setSetting(`customize:view:${ORG}`, "local");
  fixture.consumed.length = 0;
  cloudMcpCache.clear();
  fixture.authStarts = 0;
  fixture.role = "member";
  fixture.authStatus = "authenticated";
  fixture.features = new Set();
  fixture.readCloudMcp = null;
  fixture.repositories = async () => [];
  fixture.save = null;
  fixture.probe = null;
  fixture.saves = [];
  fixture.saved = [];
  fixture.choices = [];
  fixture.failRequired = false;
  fixture.usedIn = null;
  fixture.recovery = null;
  fixture.removal = null;
  fixture.removalReads = [];
  cloudRepositoriesCache.clear();
  mcpConnectionCache.clear();
  removeSetting(`customize:github-placement:${ORG}`);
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
        // No period, as the frame has it (Cust-MCP-Scope #5).
    expect(empty.textContent).toBe(share ? "Acme hasn’t shared any servers yetShare a server" : "Acme hasn’t shared any servers yet");
    // Only the empty card offers Share a server, for an admin only.
    expect([...host.querySelectorAll("button")].filter((button) => button.textContent === "Share a server")).toHaveLength(share ? 1 : 0);
    // An empty organization shows only its empty card (Cust-MCP-Scope #5).
    expect(host.textContent).not.toContain("You manage these");
    if (!share) return;
    await act(async () => [...empty.querySelectorAll("button")].find((button) => button.textContent === "Share a server")!.click());
    // Share opens its own form (Cust-MCP-Edit-flows #2); unticking "Members
    // can turn it off" requires the new server.
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.querySelector("h2")!.textContent).toBe("Share a server with Acme");
    const type = async (input: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type(dialog.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://notion.example/mcp");
    // Share has no Name: the server is named for its address (Cust-MCP-Edit-flows #2).
    expect(dialog.querySelector("input[placeholder='e.g. context7']")).toBeNull();
    await act(async () => [...dialog.querySelectorAll("label")].find((label) => label.textContent?.includes("Members can turn it off"))!.click());
    await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Share")!.click());
    await flush();
    expect(fixture.saved).toEqual([expect.objectContaining({ owner: "organization", repository: null })]);
    expect(JSON.stringify(fixture.saved[0])).toContain('"name":"notion"');
    const id = (fixture.saved[0] as { id: string }).id;
    expect(fixture.choices).toContainEqual(["required", KEY, id, true]);
  });

  it("keeps a shared server whose required flag failed, and reads the list again instead of offering a second Share", async () => {
    fixture.role = "admin";
    fixture.rows = [];
    fixture.failRequired = true;
    let reads = 0;
    fixture.readCloudMcp = async () => { reads++; return fixture.rows; };
    setSetting("customize:selection", { category: "mcp", provider: "zeros" });
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await render();
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Share a server")!.click());
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const type = async (input: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type(dialog.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://notion.example/mcp");
    // Share has no Name: the server is named for its address (Cust-MCP-Edit-flows #2).
    expect(dialog.querySelector("input[placeholder='e.g. context7']")).toBeNull();
    await act(async () => [...dialog.querySelectorAll("label")].find((label) => label.textContent?.includes("Members can turn it off"))!.click());
    const before = reads;
    const { toast } = await import("../../../shared/ui/primitives/elements");
    const error = vi.spyOn(toast, "error");
    await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Share")!.click());
    await flush();
    expect(fixture.saved).toHaveLength(1);
    expect(reads).toBeGreaterThan(before);
    expect(error).toHaveBeenCalledExactlyOnceWith("Shared, but members can still turn it off. Try again in its drawer.");
  });

  const shareExcluding = async (repositories: readonly string[]) => {
    setSetting("customize:selection", { category: "mcp", provider: "zeros" });
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await render();
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Share a server")!.click());
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => {
      const input = dialog.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "https://notion.example/mcp");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => dialog.querySelector<HTMLButtonElement>("button[aria-label^='Used in']")!.click());
    await flush();
    for (const repository of repositories) {
      await act(async () => [...document.querySelectorAll<HTMLElement>("[data-mcp-share-used-in] label")].find((node) => node.textContent === repository)!.click());
    }
    await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Share")!.click());
    await flush();
  };

  it("shares a server with its Used in in the same request, naming each repository by its GitHub ID", async () => {
    fixture.role = "admin";
    fixture.rows = [];
    fixture.repositories = async () => [{ value: "acme/app", label: "acme/app", id: "42" }, { value: "acme/web", label: "acme/web" }];
    const { toast } = await import("../../../shared/ui/primitives/elements");
    const error = vi.spyOn(toast, "error");
    await shareExcluding(["acme/app", "acme/web"]);
    expect(fixture.saved).toEqual([expect.objectContaining({ owner: "organization", repository: null,
      usedIn: { excluded: [{ repository: "acme/app", repositoryId: "42" }, { repository: "acme/web" }] } })]);
    // The repositories' GitHub placement admits them.
    expect(fixture.saves).toEqual([KEY]);
    expect(fixture.choices.filter((choice) => choice[0] === "used-in")).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it("shares nothing when a repository it leaves out changed, and reads the repositories again", async () => {
    fixture.role = "admin";
    fixture.rows = [];
    let repositoryReads = 0;
    fixture.repositories = async () => { repositoryReads++; return [{ value: "acme/app", label: "acme/app", id: "42" }]; };
    const { ControlPlaneError } = await import("../../team/control-plane");
    let readsAtSave = 0;
    fixture.save = async () => {
      readsAtSave = repositoryReads;
      throw new ControlPlaneError(409, "mcp_repository_changed", "A repository changed. Choose where this server is used again.");
    };
    const { toast } = await import("../../../shared/ui/primitives/elements");
    const error = vi.spyOn(toast, "error");
    await shareExcluding(["acme/app"]);
    await flush();
    expect(fixture.saved).toHaveLength(1);
    expect(fixture.choices.filter((choice) => choice[0] === "used-in")).toEqual([]);
    expect(error).toHaveBeenCalledExactlyOnceWith("A repository changed. Choose where this server is used again.");
    expect(repositoryReads).toBeGreaterThan(readsAtSave);
  });

  it("with a control plane before Used in on create, shares, then reads the list again only once every exclusion has settled, even when one fails", async () => {
    fixture.role = "admin";
    fixture.rows = [];
    fixture.repositories = async () => [{ value: "acme/app", label: "acme/app" }, { value: "acme/web", label: "acme/web" }];
    const { ControlPlaneError } = await import("../../team/control-plane");
    // It refuses the key as it refuses any field it does not know.
    fixture.save = async (_key, input) => {
      if (input.usedIn) throw new ControlPlaneError(422, "invalid_mcp_config", "Invalid MCP configuration");
      return { ...(fixture.rows[0] as object), id: input.id };
    };
    let reads = 0;
    fixture.readCloudMcp = async () => { reads++; return fixture.rows; };
    let settleWeb: () => void = () => {};
    fixture.usedIn = (_key, _id, repository) => repository === "acme/app"
      ? Promise.reject(new Error("Couldn’t reach Zeros."))
      : new Promise((resolve) => { settleWeb = () => resolve({}); });
    setSetting("customize:selection", { category: "mcp", provider: "zeros" });
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await render();
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Share a server")!.click());
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => {
      const input = dialog.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "https://notion.example/mcp");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => dialog.querySelector<HTMLButtonElement>("button[aria-label^='Used in']")!.click());
    await flush();
    for (const repository of ["acme/app", "acme/web"]) {
      await act(async () => [...document.querySelectorAll<HTMLElement>("[data-mcp-share-used-in] label")].find((node) => node.textContent === repository)!.click());
    }
    const { toast } = await import("../../../shared/ui/primitives/elements");
    const error = vi.spyOn(toast, "error");
    await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Share")!.click());
    await flush();
    // Shared once more without it, under the same ID: the first request created nothing.
    expect(fixture.saved).toEqual([expect.objectContaining({ usedIn: expect.anything() }), expect.not.objectContaining({ usedIn: expect.anything() })]);
    expect((fixture.saved[1] as { id: string }).id).toBe((fixture.saved[0] as { id: string }).id);
    expect(fixture.choices.filter((choice) => choice[0] === "used-in").map((choice) => choice[3])).toEqual(["acme/app", "acme/web"]);
    const beforeSettled = reads;
    await act(async () => settleWeb());
    await flush();
    // The reconciling read comes after the last response, so it can't be overwritten by it.
    expect(reads).toBeGreaterThan(beforeSettled);
    expect(error).toHaveBeenCalledExactlyOnceWith("Shared, but in every repository. Choose them again in its drawer.");
  });

  it("keeps the request while a retained list refreshes, and opens the server the refresh finds", async () => {
    cloudMcpCache.setData(KEY, []);
    fixture.recovery = { id: "r3", serverId: SERVER, organizationId: ORG };
    await render();
    await render();
    expect(host.textContent).not.toContain("no longer available");
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("shared");
    expect(fixture.consumed).toEqual(["r3"]);
  });

  it("a failed list read offers Retry without consuming the request", async () => {
    cloudMcpCache.setData(KEY, []);
    fixture.readCloudMcp = async () => { throw new Error("offline"); };
    fixture.recovery = { id: "r4", serverId: SERVER, organizationId: ORG };
    await render();
    await render();
    expect(fixture.consumed).toEqual([]);
    expect(host.textContent).not.toContain("no longer available");
    const alert = [...host.querySelectorAll('[role="alert"]')].find((node) => node.textContent?.includes("Couldn’t load this MCP server."))!;
    fixture.readCloudMcp = null;
    await act(async () => [...alert.querySelectorAll("button")].find((button) => button.textContent === "Retry")!.click());
    await render();
    expect(fixture.consumed).toEqual(["r4"]);
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("shared");
  });
});

describe("repositories in the redesign", () => {
  const repoServer = {
    id: SERVER, kind: "mcp", owner: "user", repository: "acme/app", revision: 1,
    config: { name: "repo-docs", transport: "http", url: "https://docs.example/mcp" },
    secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00Z",
  };
  const catalogKeys: string[] = [];
  beforeEach(() => {
    catalogKeys.length = 0;
    fixture.repositories = async (key) => {
      catalogKeys.push(key);
      return key.endsWith(":cloud") ? [{ value: "acme/app", label: "acme/app" }] : [];
    };
    setSetting("customize:selection", { category: "mcp", provider: "zeros" });
  });

  it("keeps a remembered repository view while the account is still settling", async () => {
    fixture.authStatus = "loading";
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    await render();
    expect(getSetting(`customize:view:${ORG}`, null)).toBe("gh:acme/app");
    expect(host.querySelector("button[aria-label^='Install MCPs for']")!.getAttribute("aria-label")).toBe("Install MCPs for acme/app");
  });

  it("reads the catalog and writes repository servers through the saved GitHub placement", async () => {
    fixture.features = new Set(["cloud-workspaces"]);
    fixture.rows = [repoServer];
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    setSetting(`customize:github-placement:${ORG}`, "cloud");
    await render();
    await render();
    // Cloud placement: the organization's Cloud GitHub catalog admits the view.
    expect(catalogKeys).toEqual([`key:${ORG}:cloud`]);
    expect(getSetting(`customize:view:${ORG}`, null)).toBe("gh:acme/app");
    // The interim Repository connection card is gone (D6).
    expect(host.querySelector("[aria-label='GitHub connection for repository selection']")).toBeNull();
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button[aria-haspopup='dialog']")].find((button) => button.textContent?.includes("repo-docs"))!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[role="dialog"] [role="switch"]')!.click());
    await flush();
    expect(fixture.saves).toEqual([`key:${ORG}:cloud`]);
  });

  it("offers no placement where the cloud-workspaces feature is off, and keeps the Mac path", async () => {
    fixture.rows = [repoServer];
    setSetting(`customize:view:${ORG}`, "user");
    setSetting(`customize:github-placement:${ORG}`, "cloud");
    await render();
    expect(host.querySelector("[aria-label='GitHub connection for repository selection']")).toBeNull();
  });
});

describe("tool checks in the redesign", () => {
  const oauthServer = {
    id: SERVER, kind: "mcp", owner: "user", repository: null, revision: 1,
    config: { name: "linear", transport: "http", url: "https://linear.example/mcp", auth: "oauth" },
    secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00Z", oauth: { status: "connected" },
  };
  const openServer = async () => {
    await render();
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button[aria-haspopup='dialog']")].find((button) => button.textContent?.includes("linear"))!.click());
    await flush();
  };
  beforeEach(() => {
    setSetting("customize:selection", { category: "mcp", provider: "zeros" });
    setSetting(`customize:view:${ORG}`, "user");
    fixture.rows = [oauthServer];
  });

  it("loads tools after a sign-in that recorded only the account status", async () => {
    const results = [
      { status: "needs-auth", stages: [] },
      { status: "connected", stages: [], toolCount: 1, tools: ["create_issue"] },
    ];
    const probe = vi.fn(async () => results.shift()!);
    fixture.probe = probe;
    await openServer();
    expect(probe).toHaveBeenCalledTimes(1);
    // What a completed sign-in records: connected, no tool list.
    await act(async () => rememberMcpConnection(KEY, oauthServer.config, { status: "connected", stages: [] }, oauthServer));
    await flush();
    expect(probe).toHaveBeenCalledTimes(2);
    expect([...host.querySelectorAll('[role="dialog"] li > span')].map((item) => item.textContent)).toEqual(["Create issue"]);
    await flush();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("a member makes a shared server's tool stricter for themselves, never looser (U9)", async () => {
    fixture.rows = [{ ...oauthServer, owner: "organization", canEdit: false, memberToolPermissions: null,
      config: { ...oauthServer.config, tool_permissions: { v: 1, defaults: { changes: "ask" } } } }];
    setSetting(`customize:view:${ORG}`, "org");
    fixture.probe = vi.fn(async () => ({ status: "connected", stages: [], toolCount: 1, tools: ["create_issue"] }));
    await openServer();
    const segment = (label: string) => host.querySelector<HTMLButtonElement>(`[role="dialog"] li [aria-label="Create issue"] [role="radio"]:nth-child(${["Off", "Ask", "Allow"].indexOf(label) + 1})`)!;
    expect(segment("Allow").getAttribute("aria-disabled")).toBe("true");
    await act(async () => segment("Allow").click());
    await act(async () => segment("Off").click());
    await flush();
    expect(fixture.choices).toEqual([["tool-rules", KEY, SERVER, { v: 1, tools: { create_issue: "off" } }]]);
  });

  it("reads the list again only when the drawer's check differs from the listed one", async () => {
    const reads: string[] = [];
    fixture.readCloudMcp = async (key) => { reads.push(key); return fixture.rows; };
    fixture.probe = vi.fn(async () => ({ status: "connected", stages: [], toolCount: 2, tools: ["a", "b"] }));
    await openServer();
    await flush();
    expect(reads).toEqual([KEY, KEY]);
    await act(async () => root.unmount());
    root = createRoot(host);
    cloudMcpCache.clear();
    mcpConnectionCache.clear();
    reads.length = 0;
    fixture.rows = [{ ...oauthServer, lastCheck: { status: "connected", toolCount: 2, checkedAt: "2026-12-01T09:00:00.000Z" } }];
    await openServer();
    await flush();
    expect(reads).toEqual([KEY]);
  });

  it("a confirmed empty inventory for the exact key needs no check", async () => {
    const probe = vi.fn(async () => ({ status: "connected", stages: [] }));
    fixture.probe = probe;
    mcpConnectionCache.setData(mcpConnectionKey(KEY, oauthServer.config, oauthServer), { status: "connected", stages: [], toolCount: 0, tools: [] });
    await openServer();
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("member choices and repository views in the redesign", () => {
  const OTHER = "77777777-7777-4777-8777-777777777777", MINE = "88888888-8888-4888-8888-888888888888", REPO = "99999999-9999-4999-8999-999999999999";
  const server = (id: string, owner: string, name: string, extra: object = {}) => ({
    id, kind: "mcp", owner, repository: null, revision: 1, config: { name, transport: "http", url: `https://${name}.example/mcp` },
    secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: owner === "user", updatedAt: "2026-01-01T00:00:00Z",
    use: true, usedIn: { excluded: [] }, accountRepositories: [], ...extra,
  });
  const rowButton = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button[aria-haspopup='dialog']")].find((button) => button.textContent?.includes(name))!;
  beforeEach(() => {
    setSetting("customize:selection", { category: "mcp", provider: "zeros" });
    fixture.repositories = async () => [{ value: "acme/app", label: "acme/app" }, { value: "acme/web", label: "acme/web" }];
    fixture.rows = [
      server(REPO, "user", "repo-docs", { repository: "acme/app" }),
      server(SERVER, "organization", "notion"),
      server(OTHER, "organization", "sentry", { usedIn: { excluded: ["acme/app"] } }),
      server(MINE, "user", "linear"),
    ];
  });

  it("lists what a repository gets and where each comes from", async () => {
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    await render();
    const label = (row: Element) => {
      const copy = row.cloneNode(true) as Element;
      copy.querySelectorAll("[data-mcp-letter-tile]").forEach((tile) => tile.remove());
      return copy.textContent;
    };
    const own = host.querySelector("[aria-label='Only in this repository']")!;
    expect([...own.querySelectorAll("button[aria-haspopup='dialog']")].map(label)).toEqual(["repo-docsMyself · Needs connection"]);
    const also = host.querySelector("[aria-label='From your views']")!;
    expect([...also.querySelectorAll("button[aria-haspopup='dialog']")].map(label)).toEqual([
      "linearMyself · Needs connection", "notionAcme · Needs connection", "sentryAcme · off in this repository",
    ]);
  });

  it("a member turns a shared server off for themselves and reads its Used in (D72 A)", async () => {
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await act(async () => rowButton("notion").click());
    await flush();
    const use = drawerSection(host, "Use")!;
    expect([...use.querySelectorAll('[role="switch"]')].map((node) => node.getAttribute("aria-label"))).toEqual(["Use notion"]);
    await act(async () => use.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await flush();
    expect(fixture.choices).toEqual([["use", KEY, SERVER, false]]);
    expect((await openUsedIn(host)).map((box) => [box.checked, box.disabled]))
      .toEqual([[true, true], [true, true]]);
  });

  it("an admin turns a shared server off for their own chats only (Q5 A, D82 A)", async () => {
    fixture.role = "admin";
    fixture.rows = fixture.rows.map((row) => ({ ...(row as object), canEdit: true }));
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await act(async () => rowButton("notion").click());
    await flush();
    const use = drawerSection(host, "Use")!;
    expect([...use.querySelectorAll('[role="switch"]')].map((node) => node.getAttribute("aria-label")))
      .toEqual(["Use notion", "Share notion with everyone"]);
    await act(async () => use.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Use notion"]')!.click());
    await flush();
    expect(fixture.choices).toEqual([["use", KEY, SERVER, false]]);
  });

  it("keeps Add server in place while Myself loads (Cust-MCP-Page-states #1)", async () => {
    setSetting("customize:selection", { category: "mcp", provider: "zeros" });
    setSetting(`customize:view:${ORG}`, "user");
    fixture.readCloudMcp = () => new Promise(() => {});
    await render();
    expect(host.querySelector("[aria-label='Servers'] [aria-busy='true'], [aria-busy='true']")).not.toBeNull();
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Add server")).toBe(true);
  });

  it.each([["member", false], ["admin", true]])("ends the organization list with Add a shared server for an admin (%s, Cust-MCP-Scope #3)", async (role, shown) => {
    fixture.role = role;
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await render();
    const add = host.querySelector<HTMLButtonElement>("[data-customize-add-row]");
    expect(add?.textContent ?? null).toBe(shown ? "Add a shared server" : null);
    if (!add) return;
    await act(async () => add.click());
    expect(host.querySelector('[role="dialog"] h2')!.textContent).toBe("Share a server with Acme");
  });

  it("keeps a shared server an admin removed open, as removed, until the member closes it (Cust-MCP-Roles #3)", async () => {
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await act(async () => rowButton("notion").click());
    await flush();
    fixture.rows = fixture.rows.filter((row) => (row as { id: string }).id !== SERVER);
    await act(async () => cloudMcpCache.invalidate(KEY));
    await flush();
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("An admin removed notion. Agents stop using it in new chats.");
    expect(dialog.querySelector("[data-mcp-status]")!.textContent).toBe("Removed");
    expect(dialog.querySelector('[role="switch"]')).toBeNull();
    expect(host.querySelector("[data-customize-removed-row]")!.textContent).toContain("Removed by an admin");
    // Without a removal record (an older control plane), Source names no one.
    expect(drawerSection(dialog, "Metadata")!.textContent).toContain("SourceRemoved by an admin");
    await act(async () => dialog.querySelector<HTMLButtonElement>("button[aria-label='Close']")!.click());
    await flush();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector("[data-customize-removed-row]")).toBeNull();
  });

  it("names who removed a shared server in its Source line (Cust-MCP-Roles #3)", async () => {
    setSetting(`customize:view:${ORG}`, "org");
    fixture.removal = { removedAt: new Date().toISOString(), removedBy: { you: false, name: "Ravi" } };
    await render();
    await act(async () => rowButton("notion").click());
    await flush();
    fixture.rows = fixture.rows.filter((row) => (row as { id: string }).id !== SERVER);
    await act(async () => cloudMcpCache.invalidate(KEY));
    await flush();
    expect(fixture.removalReads).toEqual([[KEY, SERVER]]);
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(drawerSection(dialog, "Metadata")!.textContent).toContain("SourceRemoved by Ravi (admin) · just now");
  });

  it("offline, lists every shared server under Servers with greyed switches (Cust-MCP-Page-states #2)", async () => {
    // notion needs a sign-in: online it sits in Needs attention.
    fixture.rows = fixture.rows.map((row) => (row as { id: string }).id === SERVER
      ? { ...(row as object), config: { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth" }, oauth: { status: "needs-auth" } } : row);
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await flush();
    expect(host.querySelector("[aria-label='Needs attention']")).not.toBeNull();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await act(async () => window.dispatchEvent(new Event("offline")));
    await flush();
    expect(host.querySelector("[aria-label='Needs attention']")).toBeNull();
    const switches = [...host.querySelectorAll<HTMLButtonElement>("[aria-label='Servers'] [role='switch']")];
    expect(switches.map((node) => [node.getAttribute("aria-label"), node.disabled])).toEqual([["Use notion", true], ["Use sentry", true]]);
    expect(host.querySelector("[data-customize-add-row]")).toBeNull();
  });

  it.each([[18, "18 tools"], [0, "0 tools"]])("lists a shared server waiting for your own sign-in in Needs attention and in Servers (Cust-MCP-Scope #3, %i tools)", async (toolCount, tools) => {
    fixture.rows = fixture.rows.map((row) => (row as { id: string }).id === SERVER
      ? { ...(row as object), config: { name: "vercel", transport: "http", url: "https://vercel.example/mcp", auth: "oauth" }, oauth: { status: "needs-auth" },
        lastCheck: { status: "connected", toolCount, checkedAt: "2026-01-01T00:00:00Z" } } : row);
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await flush();
    const names = (section: string) => [...host.querySelectorAll(`[aria-label='${section}'] button[aria-haspopup='dialog']`)]
      .map((row) => `${row.querySelector("[data-customize-row-name]")?.textContent} · ${row.querySelector(".text-3xxs .truncate")?.textContent}`);
    expect(names("Needs attention")).toEqual(["vercel · Sign in with your account"]);
    expect(names("Servers")).toEqual([`vercel · ${tools}`, "sentry · Needs connection"]);
  });

  it("offline keeps Add server, and greys the rows it lists on saved settings (Cust-MCP-Page-states #2)", async () => {
    setSetting(`customize:view:${ORG}`, "user");
    await render();
    await flush();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await act(async () => window.dispatchEvent(new Event("offline")));
    await flush();
    const add = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Add server")!;
    expect(add.disabled).toBe(false);
    const row = host.querySelector("[aria-label='Servers'] button[aria-haspopup='dialog']")!;
    expect(row.textContent).toContain("Offline · using saved settings");
    expect(row.querySelector("[data-customize-row-name]")!.className).toContain("text-fg3");
    // Add opens, but a Zeros server isn't written while the list is on saved settings.
    const { toast } = await import("../../../shared/ui/primitives/elements");
    const error = vi.spyOn(toast, "error");
    await act(async () => add.click());
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Custom server"))!.click());
    const type = async (input: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type(dialog.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://docs.example/mcp");
    await type(dialog.querySelector<HTMLInputElement>("input[placeholder='e.g. context7']")!, "docs");
    await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Add and sign in")!.click());
    await flush();
    expect(fixture.saved).toEqual([]);
    expect(error).toHaveBeenCalledWith("Offline · using saved settings. Tick This computer only to add it here.");
  });

  it("an admin changes where a shared server is used, through the chosen GitHub placement", async () => {
    fixture.role = "admin";
    fixture.features = new Set(["cloud-workspaces"]);
    fixture.rows = fixture.rows.map((row) => ({ ...(row as object), canEdit: true }));
    setSetting(`customize:view:${ORG}`, "org");
    setSetting(`customize:github-placement:${ORG}`, "cloud");
    await render();
    await act(async () => rowButton("notion").click());
    await flush();
    const [first] = await openUsedIn(host);
    await act(async () => first!.click());
    await flush();
    expect(fixture.choices).toEqual([["used-in", `key:${ORG}:cloud`, SERVER, "acme/app", false]]);
  });

  it.each([["member", false], ["admin", true]])("adds in a repository view for that repository, with Acme offered to an admin (%s)", async (role, offered) => {
    fixture.role = role;
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    await render();
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Add server")!.click());
    // Owner is a select, fixed to Myself for members (Cust-MCP-Edit-flows #5).
    const owner = host.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Owner"]')!;
    expect(owner.textContent).toContain("Myself");
    expect(owner.disabled).toBe(!offered);
    expect(host.querySelector('[role="dialog"]')!.textContent?.includes("Admins can pick Acme")).toBe(!offered);
    expect(host.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Repository"]')!.value).toBe("acme/app");
    if (offered) {
      await act(async () => owner.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      const acme = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === "Acme")!;
      await act(async () => acme.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      expect(owner.textContent).toContain("Acme");
    }
    const paste = host.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Paste a URL or a config"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(paste, "https://figma.example/mcp");
      paste.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => paste.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent?.startsWith("Add as a custom server"))!.click());
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === "Add and sign in")!.click());
    await flush();
    expect(fixture.saved).toEqual([expect.objectContaining({ owner: offered ? "organization" : "user", repository: "acme/app" })]);
    // D4: a new server's changing tools ask first.
    expect(fixture.saved[0]).toMatchObject({ config: { tool_permissions: { v: 1, defaults: { changes: "ask" } } } });
  });
});


describe("a Zeros server saved without sign-in whose check says it needs one", () => {
  const flora = (owner: "user" | "organization", canEdit: boolean) => ({
    id: SERVER, kind: "mcp", owner, repository: null, revision: 1,
    config: { name: "FLORA", transport: "http", url: "https://agents.flora.ai/mcp" },
    secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit, updatedAt: "2026-12-17T05:00:00Z",
    // The control plane keeps the last check (PR 2364), so a restart reads it again.
    lastCheck: { status: "needs-auth", checkedAt: "2026-12-17T05:00:00Z" },
  });
  const rowEnd = () => [...host.querySelectorAll<HTMLButtonElement>("button[aria-haspopup='dialog']")].find((button) => button.textContent?.includes("FLORA"))!.parentElement!;
  beforeEach(() => {
    setSetting("customize:selection", { category: "mcp", provider: "zeros" });
    // Saved as sign-in: the list reads it back that way.
    fixture.readCloudMcp = async () => fixture.saved.length
      ? fixture.rows.map((row) => ({ ...(row as object), revision: 2, config: (fixture.saved.at(-1) as { config: unknown }).config, oauth: { status: "needs-auth" }, lastCheck: null }))
      : fixture.rows;
  });

  it.each([["Myself", "user", "member"], ["the organization, for an admin", "organization", "admin"]] as const)("signs in from the list in %s, switching it to sign-in first", async (_place, owner, role) => {
    fixture.role = role;
    fixture.rows = [flora(owner, true)];
    setSetting(`customize:view:${ORG}`, owner === "user" ? "user" : "org");
    await render();
    expect(rowEnd().textContent).toContain(owner === "user" ? "Sign-in needed" : "Sign in with your account");
    await act(async () => [...rowEnd().querySelectorAll("button")].find((button) => button.textContent === "Sign in")!.click());
    await flush();
    expect(fixture.saved).toEqual([expect.objectContaining({ id: SERVER, owner, expectedRevision: 1,
      config: expect.objectContaining({ name: "FLORA", url: "https://agents.flora.ai/mcp", auth: "oauth" }) })]);
    await flush();
    expect(fixture.authStarts).toBe(1);
  });

  it("offers a member no Sign in that would change a shared server", async () => {
    fixture.rows = [flora("organization", false)];
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    expect([...rowEnd().querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Sign in");
    expect(fixture.authStarts).toBe(0);
  });
});
