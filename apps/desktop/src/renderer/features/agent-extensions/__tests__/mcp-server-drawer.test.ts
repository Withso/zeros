// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SideDrawer } from "../../../shared/ui/primitives/side-drawer";
import { McpServerDrawerContent, type McpDrawerRepositories, type McpServerDrawerActions } from "../customize/mcp-server-drawer";
import type { McpCloudLogs } from "../customize/mcp-cloud-logs";
import type { LocalMcpAccounts } from "../customize/mcp-local-accounts";
import type { CloudMcpExtension } from "../mcp-cloud-api";
import { cloudRows, localRows, type McpRow } from "../customize/mcp-view-sources";
import type { ThisComputerOnly, UsedInChoice } from "../customize/mcp-drawer-model";
import type { Draft } from "../mcp-server-model";
import { MCP_SECRET_SENTINEL } from "../mcp-server-model";
import type { McpAccountsActions } from "../customize/mcp-accounts-section";
import type { McpProbeResult } from "../mcp-server-editor";
import { pngLogo } from "./mcp-custom-logo-fixture";

vi.mock("../customize/mcp-logo-file", async (original) => ({ ...await original<object>(), mcpLogoFromFile: async () => pngLogo() }));

let host: HTMLDivElement;
let root: Root;
let actions: { [K in Exclude<keyof McpServerDrawerActions, "onOpenLogs" | "accounts">]-?: ReturnType<typeof vi.fn> };
let accountActions: { [K in keyof McpAccountsActions]-?: ReturnType<typeof vi.fn> };

const render = (row: McpRow, extra: {
  tools?: string[]; readOnlyTools?: string[]; locked?: string | null; checking?: boolean; placement?: ThisComputerOnly | null; without?: (keyof McpServerDrawerActions)[];
  repository?: string | null; repositories?: McpDrawerRepositories;
  signingIn?: boolean; waitingForCode?: boolean; signInWaitingFor?: string;
  toolsUpdatedAt?: number; removed?: boolean; lastCheck?: McpProbeResult; localUsedIn?: UsedInChoice[] | null; localNewRepositories?: boolean | null; moveDestination?: { place: string; servers: Record<string, unknown>[] } | null;
  callbackUrl?: string | null;
  accounts?: boolean; localAccounts?: LocalMcpAccounts | null; cloudLogs?: McpCloudLogs | null;
} = {}) => act(async () => root.render(
  createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
    createElement(McpServerDrawerContent, {
      row, organizationName: "Acme", busy: false, signingIn: extra.signingIn ?? false,
      signInWaiting: !!extra.signInWaitingFor, signInWaitingFor: extra.signInWaitingFor ?? null, checking: extra.checking ?? false,
      waitingForCode: extra.waitingForCode ?? false,
      tools: extra.tools, readOnlyTools: extra.readOnlyTools, locked: extra.locked ?? null, placement: extra.placement ?? null,
      repository: extra.repository ?? null, repositories: extra.repositories, localUsedIn: extra.localUsedIn ?? null, localNewRepositories: extra.localNewRepositories ?? null,
      toolsUpdatedAt: extra.toolsUpdatedAt, removed: extra.removed, lastCheck: extra.lastCheck, moveDestination: extra.moveDestination ?? null,
      callbackUrl: extra.callbackUrl ?? null, localAccounts: extra.localAccounts ?? null, cloudLogs: extra.cloudLogs ?? null,
      actions: {
        ...Object.fromEntries(Object.entries(actions).filter(([name]) => !extra.without?.includes(name as keyof McpServerDrawerActions))),
        ...(extra.accounts ? { accounts: accountActions } : {}),
      } as unknown as McpServerDrawerActions,
    })),
));
const button = (name: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
const section = (title: string) => [...host.querySelectorAll("section")]
  .find((node) => node.getAttribute("aria-label") === title || node.querySelector("h3")?.firstChild?.textContent === title);
/** Opens the header's ··· menu and picks an item (Edit, Remove). */
const menu = async (item: string) => {
  const trigger = host.querySelector<HTMLButtonElement>("button[aria-label^='More for']")!;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === item || node.textContent?.startsWith(`${item} `))!.click());
};
/** The ··· menu's items, opened and closed again. */
const menuItems = async () => {
  const trigger = host.querySelector<HTMLButtonElement>("button[aria-label^='More for']")!;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((node) => node.textContent);
  await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  return items;
};
/** Opens Used in's repository list; its boxes sit in a popover. */
const openUsedIn = () => act(async () => (section("Repositories") ?? section("Use"))!.querySelector<HTMLButtonElement>("button[aria-label^='Used in']")!.click());
const usedInList = () => document.querySelector<HTMLElement>("[data-mcp-used-in]");
const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};

const localRow = (server: Record<string, unknown>) => localRows({
  servers: [server], gateway: { running: true, error: null, servers: [] }, view: "local", storage: "local", canEdit: true,
})[0]!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  actions = {
    onToggle: vi.fn(), onToolChange: vi.fn(), onToolGroupChange: vi.fn(), onSaveConnection: vi.fn(async () => true), onRemove: vi.fn(), onSignIn: vi.fn(),
    onSignInWithoutBrowser: vi.fn(), onCancelSignIn: vi.fn(), onRetry: vi.fn(), onCheck: vi.fn(), onRefreshTools: vi.fn(), onSignOut: vi.fn(), onOpenBrowserAgain: vi.fn(), onAddToMine: vi.fn(),
    onMove: vi.fn(async () => true), onUse: vi.fn(), onRequired: vi.fn(), onUsedIn: vi.fn(), onUsedInNew: vi.fn(), onRepositoryAccount: vi.fn(), onMemberToolRules: vi.fn(),
    onSetLogo: vi.fn(async () => true),
  };
  accountActions = { onSignIn: vi.fn(), onAdd: vi.fn(), onMakeDefault: vi.fn(), onRename: vi.fn(), onRemove: vi.fn(), onSignOut: vi.fn(), onRepository: vi.fn() };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the server drawer", () => {
  it("edits the connection in its own step, saves only on Save, and Cancel drops the change", async () => {
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp" }));
    // The details carry no form (Cust-MCP-Edit-flows): Edit is in the ··· menu.
    expect(section("Connection")).toBeUndefined();
    await menu("Edit");
    const url = section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!;
    expect(url.value).toBe("https://docs.example/mcp");
    // Editing says what a new URL or sign-in costs (Cust-MCP-Edit-flows #1).
    expect(section("Connection")!.textContent).toContain("Changing the URL or sign-in asks every account to sign in again.");
    // Save is offered from the start; with nothing changed it only returns (Cust-MCP-Edit-flows #1).
    expect(button("Save")!.disabled).toBe(false);
    await act(async () => button("Save")!.click());
    expect(actions.onSaveConnection).not.toHaveBeenCalled();
    expect(section("Connection")).toBeUndefined();
    await menu("Edit");
    await type(section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://docs.example/v2");
    await act(async () => button("Cancel")!.click());
    expect(section("Connection")).toBeUndefined();
    await menu("Edit");
    expect(section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!.value).toBe("https://docs.example/mcp");
    await type(section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://docs.example/v2");
    await act(async () => button("Save")!.click());
    expect(actions.onSaveConnection).toHaveBeenCalledTimes(1);
    const draft = actions.onSaveConnection.mock.calls[0]![0] as Draft;
    expect(draft).toMatchObject({ name: "docs", transport: "http", url: "https://docs.example/v2" });
    // A saved change returns to the details.
    expect(section("Connection")).toBeUndefined();
  });

  it("changes the logo in Edit without saving the definition, shows it, and resets it (Cust-MCP-Add-flows #2)", async () => {
    const pick = async () => {
      const input = host.querySelector<HTMLInputElement>("input[type='file']")!;
      Object.defineProperty(input, "files", { value: [new File(["x"], "logo.png", { type: "image/png" })], configurable: true });
      await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
      await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    };
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp" }));
    await menu("Edit");
    expect(button("Change logo")).toBeDefined();
    await pick();
    expect(section("Connection")!.querySelector("img")?.getAttribute("src")).toBe(pngLogo());
    await act(async () => button("Save")!.click());
    // A logo alone never writes the server, so its running chats go on.
    expect(actions.onSaveConnection).not.toHaveBeenCalled();
    expect(actions.onSetLogo).toHaveBeenCalledWith(pngLogo(), "docs");
    expect(section("Connection")).toBeUndefined();

    // Saved: the header shows it, and Edit offers Reset.
    const saved = { ...localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp" }), customLogo: pngLogo() };
    await render(saved);
    expect(host.querySelector("img")?.getAttribute("src")).toBe(pngLogo());
    await menu("Edit");
    expect(section("Connection")!.textContent).toContain("Your own logo.");
    await act(async () => button("Reset")!.click());
    await type(section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='e.g. context7']")!, "docs-2");
    await act(async () => button("Save")!.click());
    expect(actions.onSaveConnection).toHaveBeenCalledTimes(1);
    expect(actions.onSetLogo).toHaveBeenLastCalledWith(null, "docs-2");
  });

  it("offers no logo change where the server can't be edited that way", async () => {
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp" }), { without: ["onSetLogo"] });
    await menu("Edit");
    expect(host.querySelector("input[type='file']")).toBeNull();
    expect(button("Change logo")).toBeUndefined();
  });

  it("checks the draft before saving", async () => {
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp" }));
    await menu("Edit");
    await type(section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "not a url");
    await act(async () => button("Save")!.click());
    expect(actions.onSaveConnection).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("valid HTTP or HTTPS");
  });

  it("switches Use, sets tools Off or Allow on a settings-file server, and removes", async () => {
    // The gateway enforces tool access for servers it fronts (API key, sign-in).
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "header", disabled_tools: ["write"] }), { tools: ["read", "write"] });
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(actions.onToggle).toHaveBeenCalledWith(false);
    const groups = [...host.querySelectorAll('[role="radiogroup"]')].filter((node) => node.getAttribute("aria-label") !== "Server type");
    expect(groups.map((group) => group.querySelector('[aria-checked="true"]')!.textContent)).toEqual(["Allow", "Off"]);
    // The settings file keeps no Ask rules: Ask and the groups need Zeros' MCP store.
    expect(groups[0]!.textContent).toBe("OffAllow");
    expect(section("Tool groups")).toBeUndefined();
    await act(async () => groups[0]!.querySelector<HTMLButtonElement>('[role="radio"]')!.click());
    expect(actions.onToolChange).toHaveBeenCalledWith("read", "off");
    await menu("Remove");
    expect(actions.onRemove).toHaveBeenCalled();
    expect(host.querySelector("dl")!.textContent).toContain("This computer");
  });

  it("offers Off, Ask and Allow by group and by tool once Zeros asks (B16, Q9)", async () => {
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "header",
      tool_permissions: { v: 1, defaults: { changes: "ask" }, tools: { drop: "off", publish: "allow" } } }),
    { tools: ["drop", "list", "publish", "update"], readOnlyTools: ["list"] });
    const groupList = host.querySelector('[aria-label="Tool groups"]')!;
    const groupControls = [...groupList.querySelectorAll('[role="radiogroup"]')];
    // Each group sits in the one Tools card with its count (Cust-MCP-Drawer G3).
    expect(section("Tools")!.contains(groupList)).toBe(true);
    expect(groupList.textContent).toContain("1 tool");
    expect(groupList.textContent).toContain("3 tools");
    expect(groupControls.map((group) => [group.getAttribute("aria-label"), group.textContent, group.querySelector('[aria-checked="true"]')!.textContent]))
      .toEqual([["Read-only", "OffAskAllow", "Allow"], ["Can make changes", "OffAskAllow", "Ask"]]);
    // A tool's own rule wins; the rest follow their group.
    const toolControls = [...section("Tools")!.querySelectorAll("li [role='radiogroup']")];
    expect(toolControls.map((group) => [group.getAttribute("aria-label"), group.querySelector('[aria-checked="true"]')!.textContent]))
      .toEqual([["Drop", "Off"], ["List", "Allow"], ["Publish", "Allow"], ["Update", "Ask"]]);
    await act(async () => [...groupControls[0]!.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((node) => node.textContent === "Ask")!.click());
    expect(actions.onToolGroupChange).toHaveBeenCalledExactlyOnceWith("read_only", "ask");
    await act(async () => [...toolControls[3]!.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((node) => node.textContent === "Off")!.click());
    expect(actions.onToolChange).toHaveBeenCalledExactlyOnceWith("update", "off");
  });

  it("treats every tool as one that can make changes when the server marks none read-only", async () => {
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "header",
      tool_permissions: { v: 1, defaults: { read_only: "allow", changes: "ask" } } }), { tools: ["list"] });
    expect(section("Tools")!.querySelector("li [role='radiogroup'] [aria-checked='true']")!.textContent).toBe("Ask");
  });

  it.each([
    ["a stdio server", { name: "files", transport: "stdio", command: "npx", disabled_tools: ["write"] }],
    ["an HTTP server without gateway auth", { name: "docs", transport: "http", url: "https://docs.example/mcp", disabled_tools: ["write"] }],
  ])("lists tools without Off or Allow for %s, which runs directly", async (_name, server) => {
    // Direct registrations do not carry disabled_tools, so Off would not apply.
    await render(localRow(server), { tools: ["read", "write"] });
    const tools = section("Tools")!;
    expect([...tools.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["Read", "Write"]);
    expect(tools.querySelector('[role="radiogroup"]')).toBeNull();
    expect(tools.textContent).toContain("Tool limits aren’t supported here yet.");
    expect(host.querySelector("button[aria-label='More for files'], button[aria-label='More for docs']")).not.toBeNull();
  });

  it("is read-only for a member viewing an organization server", async () => {
    const row = cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "organization", repository: null, revision: 1,
      config: { name: "shared", transport: "http", url: "https://shared.example/mcp", auth: "oauth" },
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: false, updatedAt: "2026-01-01T00:00:00Z", oauth: { status: "needs-auth" },
    }], { editable: true })[0]!;
    await render(row, { tools: ["read"] });
    // A member only copies its configuration: no Edit or Remove.
    expect(await menuItems()).toEqual(["Copy configuration"]);
    expect(host.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
    // Not signed in yet: tools from an earlier check stay hidden.
    expect(host.querySelector('[role="radio"]')).toBeNull();
    // Before it connects there is no Tools card at all (Repositories only).
    expect(section("Tools")).toBeUndefined();
    // Members still sign in with their own account.
    await act(async () => button("Sign in")!.click());
    expect(actions.onSignIn).toHaveBeenCalled();
    expect(host.querySelector("dl")!.textContent).toContain("Everyone in Acme");
  });

  it("locks editing while offline", async () => {
    const row = cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "user", repository: null, revision: 1,
      config: { name: "mine", transport: "http", url: "https://mine.example/mcp" },
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00Z",
    }], { editable: true })[0]!;
    await render(row, { locked: "Offline · using saved settings" });
    expect(host.textContent).toContain("Offline · using saved settings");
    expect(await menuItems()).toEqual(["Copy configuration"]);
    expect(host.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
  });

  it("offers Add to mine for a server found in another tool", async () => {
    const row: McpRow = { ...localRow({ name: "linear", transport: "http", url: "https://linear.example/mcp" }), storage: "found", canEdit: false, source: "From Cursor" };
    await render(row);
    expect(section("Use")).toBeUndefined();
    await act(async () => button("Add to mine")!.click());
    expect(actions.onAddToMine).toHaveBeenCalled();
  });

  it("checks a This computer server on demand, and Retry stays for gateway servers", async () => {
    const row = localRow({ name: "files", transport: "http", url: "https://files.example/mcp" });
    await render(row);
    await act(async () => button("Check connection")!.click());
    expect(actions.onCheck).toHaveBeenCalledTimes(1);
    await render(row, { checking: true });
    expect(button("Check connection")!.disabled).toBe(true);
    // Without a check action (a gateway or cloud server), a failure offers Retry.
    const failed = localRows({
      servers: [{ name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "header" }],
      gateway: { running: true, error: null, servers: [{ name: "docs", url: "https://docs.example/mcp", state: "error", toolCount: 0, detail: "503" }] },
      view: "local", storage: "local", canEdit: true,
    })[0]!;
    await render(failed, { without: ["onCheck"] });
    expect(button("Check connection")).toBeUndefined();
    await act(async () => button("Retry")!.click());
    expect(actions.onRetry).toHaveBeenCalled();
  });

  it("shows the failed connection step, the server's last line and Retry in place of the status card (Cust-MCP-Signin #4)", async () => {
    const row = cloudRows([{
      id: "33333333-3333-4333-8333-333333333333", kind: "mcp", owner: "user", repository: null, revision: 1,
      config: { name: "github", transport: "http", url: "https://api.github.example/mcp" }, secrets: { env: [], headers: [], oauthClientSecret: false },
      canEdit: true, updatedAt: "2026-01-01T00:00:00.000Z",
    }], { editable: true })[0]!;
    const connection: McpProbeResult = { status: "failed", message: "The server did not complete the MCP connection check", stages: [
      { stage: "validation", status: "passed" }, { stage: "transport", status: "passed" }, { stage: "initialize", status: "failed" },
    ] };
    await render({ ...row, status: { label: "Connection failed", hint: "", tone: "error", action: "check", problem: "protocol" }, tone: "error" }, { lastCheck: connection, without: ["onCheck"] });
    expect(section("Status")).toBeUndefined();
    const card = section("Connection")!;
    expect([...card.querySelectorAll("li")].map((step) => [step.textContent, step.getAttribute("data-step")])).toEqual([
      ["Details saved", "done"], ["Server reached", "done"], ["The server didn’t accept the MCP connection", "failed"], ["Load tools", "pending"],
    ]);
    expect(card.textContent).toContain("The server did not complete the MCP connection check");
    expect(card.querySelector("[data-mcp-check-log]")!.tagName).toBe("P");
    // Retry beside the title, then the Server card and Metadata only.
    expect(card.querySelector("h3")!.parentElement!.querySelector("button")!.textContent).toBe("Retry");
    for (const title of ["Use", "Account", "Repositories", "Tools"]) expect(section(title)).toBeUndefined();
    const server = section("Server")!;
    expect(server.textContent).toContain("Check the address ends in /mcp");
    expect(server.querySelector<HTMLInputElement>("input")!.value).toBe("https://api.github.example/mcp");
    await act(async () => [...card.querySelectorAll("button")].find((node) => node.textContent === "Retry")!.click());
    expect(actions.onRetry).toHaveBeenCalledTimes(1);
    expect(actions.onSaveConnection).not.toHaveBeenCalled();
  });

  it("saves a fixed address before Retry checks it again (Cust-MCP-Signin #4)", async () => {
    const extension = (url: string, revision: number) => ({
      id: "33333333-3333-4333-8333-333333333333", kind: "mcp" as const, owner: "user" as const, repository: null, revision,
      config: { name: "github", transport: "http", url }, secrets: { env: [], headers: [], oauthClientSecret: false },
      canEdit: true, updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const failedRow = (url: string, revision: number) => ({ ...cloudRows([extension(url, revision)], { editable: true })[0]!,
      status: { label: "Connection failed", hint: "", tone: "error" as const, action: "check" as const, problem: "protocol" as const }, tone: "error" as const });
    const connection: McpProbeResult = { status: "failed", message: "404", stages: [
      { stage: "validation", status: "passed" }, { stage: "transport", status: "passed" }, { stage: "initialize", status: "failed" },
    ] };
    actions.onSaveConnection.mockResolvedValue(true);
    await render(failedRow("https://api.github.example", 1), { lastCheck: connection, without: ["onCheck"] });
    const url = section("Server")!.querySelector<HTMLInputElement>("input")!;
    await type(url, "https://api.github.example/mcp");
    await act(async () => button("Retry")!.click());
    expect((actions.onSaveConnection.mock.calls[0]![0] as Draft).url).toBe("https://api.github.example/mcp");
    expect(actions.onRetry).not.toHaveBeenCalled();
    // The saved server comes back: Retry checks it.
    await render(failedRow("https://api.github.example/mcp", 2), { lastCheck: connection, without: ["onCheck"] });
    expect(actions.onRetry).toHaveBeenCalledOnce();
  });

  it("shows the steps while signing in, with Cancel and Open browser again (Cust-MCP-Add-flows #3)", async () => {
    await render(localRow({ name: "acme-tools", transport: "http", url: "https://mcp.acme.dev/mcp", auth: "oauth" }), { signingIn: true });
    const card = section("Connecting")!;
    expect([...card.querySelectorAll("li")].map((step) => step.textContent)).toEqual([
      "Details saved", "Server reached", "MCP connection", "Waiting for your browser sign-in…", "Load tools",
    ]);
    // The pill says Connecting, and the drawer holds the steps and Metadata only.
    expect(host.querySelector("[data-mcp-status]")!.textContent).toBe("Connecting");
    for (const title of ["Use", "Account", "Repositories", "Tools"]) expect(section(title)).toBeUndefined();
    expect(section("Server")).toBeUndefined();
    await act(async () => [...card.querySelectorAll("button")].find((node) => node.textContent === "Open browser again")!.click());
    expect(actions.onOpenBrowserAgain).toHaveBeenCalledTimes(1);
    await act(async () => [...card.querySelectorAll("button")].find((node) => node.textContent === "Cancel")!.click());
    expect(actions.onCancelSignIn).toHaveBeenCalledTimes(1);
    // Without a link to open again, only Cancel.
    await render(localRow({ name: "acme-tools", transport: "http", url: "https://mcp.acme.dev/mcp", auth: "oauth" }), { signingIn: true, without: ["onOpenBrowserAgain"] });
    expect([...section("Connecting")!.querySelectorAll("button")].map((node) => node.textContent)).toEqual(["Cancel"]);
  });

  it("asks before signing out of the only account, and Cancel keeps it (Cust-MCP-Accounts #2)", async () => {
    const row = localRows({
      servers: [{ name: "sentry", transport: "http", url: "https://mcp.sentry.dev/mcp", auth: "oauth" }],
      gateway: { running: true, error: null, servers: [{ name: "sentry", url: "https://mcp.sentry.dev/mcp", state: "connected", toolCount: 12 }] },
      view: "local", storage: "local", canEdit: true,
    })[0]!;
    await render(row);
    const account = () => section("Account")!;
    await act(async () => button("Sign out")!.click());
    expect(actions.onSignOut).not.toHaveBeenCalled();
    expect(account().textContent).toContain("This is Sentry’s only account. Agents lose its tools until you sign in again.");
    await act(async () => button("Cancel")!.click());
    expect(account().textContent).not.toContain("only account");
    await act(async () => button("Sign out")!.click());
    const confirm = [...account().querySelectorAll("[role='group'] button")].find((node) => node.textContent === "Sign out")!;
    await act(async () => (confirm as HTMLButtonElement).click());
    expect(actions.onSignOut).toHaveBeenCalledTimes(1);
  });

  it("opens on 6 tools, pages 50 more at a time, and search starts over (Cust-MCP-States #1)", async () => {
    const tools = Array.from({ length: 120 }, (_, index) => `tool_${String(index).padStart(3, "0")}`);
    await render(localRow({ name: "big", transport: "http", url: "https://big.example/mcp" }), { tools });
    const listed = () => section("Tools")!.querySelectorAll("li").length;
    expect(listed()).toBe(6);
    // "Show more" sits inside the one Tools card, under the list.
    expect(section("Tools")!.querySelector("ul")!.parentElement!.contains(button("Show 50 more")!)).toBe(true);
    expect(host.querySelector<HTMLInputElement>("input[aria-label='Search tools']")!.placeholder).toBe("Search 120 tools");
    await act(async () => button("Show 50 more")!.click());
    expect(listed()).toBe(56);
    await act(async () => button("Show 50 more")!.click());
    expect(listed()).toBe(106);
    await act(async () => button("Show 14 more")!.click());
    expect(listed()).toBe(120);
    expect(button("Show 14 more")).toBeUndefined();
    await type(host.querySelector<HTMLInputElement>("input[aria-label='Search tools']")!, "tool_0");
    expect(listed()).toBe(6);
    expect(button("Show 50 more")).toBeDefined();
  });

  it("reads tool names as words, searches both forms, and refreshes", async () => {
    await render(localRow({ name: "big", transport: "http", url: "https://big.example/mcp" }), { tools: ["list_issues", "getIssue", "a", "b", "c", "d", "e"] });
    const tools = section("Tools")!;
    expect([...tools.querySelectorAll("li > span")].slice(0, 2).map((item) => item.textContent)).toEqual(["List issues", "Get issue"]);
    await type(host.querySelector<HTMLInputElement>("input[aria-label='Search tools']")!, "list is");
    expect([...section("Tools")!.querySelectorAll("li > span")].map((item) => item.textContent)).toEqual(["List issues"]);
    await act(async () => button("Refresh")!.click());
    expect(actions.onRefreshTools).toHaveBeenCalledTimes(1);
  });

  it("puts Search and Refresh in the tools card, with a search icon, and says when the tools were read (Cust-MCP-States #1)", async () => {
    const tools = ["list_issues", "get_issue", "a", "b", "c", "d", "e"];
    const row = localRow({ name: "big", transport: "http", url: "https://big.example/mcp", auth: "header" });
    await render(row, { tools, toolsUpdatedAt: Date.now() - 5 * 60_000 });
    const tools_ = section("Tools")!;
    expect(tools_.querySelector("h3")!.textContent).toBe("ToolsUpdated 5 min ago");
    const search = tools_.querySelector<HTMLInputElement>("input[aria-label='Search tools']")!;
    const card = tools_.querySelector("ul")!.parentElement!;
    // One card: the search row first, then the tools.
    expect(card.contains(search)).toBe(true);
    expect(card.contains(button("Refresh")!)).toBe(true);
    expect(card.firstElementChild!.contains(search)).toBe(true);
    expect(search.closest("[data-slot='input-group']")!.querySelector("svg")).not.toBeNull();
    // Without a read time it keeps the count.
    await render(row, { tools });
    expect(section("Tools")!.querySelector("h3")!.textContent).toBe("Tools7 tools");
  });

  it("shows a command server's Command card, with no status card or Check connection (Cust-MCP-Repos #2, Cust-MCP-RunsIn #3)", async () => {
    await render(localRow({ name: "postgres", transport: "stdio", command: "uvx", args: ["mcp-postgres", "--readonly"], env: { DATABASE_URL: MCP_SECRET_SENTINEL } }));
    expect(section("Status")).toBeUndefined();
    expect(button("Check connection")).toBeUndefined();
    const facts = [...section("Command")!.querySelectorAll("dt")].map((term) => [term.textContent, term.nextElementSibling!.textContent]);
    // Environment says how many and where their values stay (Cust-MCP-RunsIn #3).
    expect(facts).toEqual([["Command", "uvx mcp-postgres --readonly"], ["Environment1 variable · Keychain", "DATABASE_URL"], ["Working directory", "Workspace folder"]]);
    // The command is not repeated under Metadata.
    expect([...section("Metadata")!.querySelectorAll("dt")].map((term) => term.textContent)).toEqual(["Source", "Transport", "Available to", "Identifier"]);
    // A check never runs a command, so nothing offers one, and until a chat
    // starts it there is no Tools card (Cust-MCP-States #4, Repos #2).
    expect(section("Tools")).toBeUndefined();
  });

  it("shows no Tools card before a server connects, keeping Repositories settable", async () => {
    await render(localRow({ name: "fresh", transport: "http", url: "https://fresh.example/mcp" }));
    expect(section("Tools")).toBeUndefined();
    expect(host.textContent).not.toContain("Tools appear");
    expect(section("Repositories") ?? section("Use")).toBeDefined();
  });

  it("waits for the code while signing in without a browser; the dialog takes it, not the drawer (Cust-MCP-Signin #2)", async () => {
    await render(localRow({ name: "figma", transport: "http", url: "https://figma.example/mcp", auth: "oauth" }), { signingIn: true, waitingForCode: true });
    expect(host.querySelector("[data-mcp-no-browser]")).toBeNull();
    expect(section("Connecting")!.textContent).toContain("Waiting for the code…");
    await act(async () => button("Cancel")!.click());
    expect(actions.onCancelSignIn).toHaveBeenCalled();
  });

  it("edits with the logo in Name and where the keys are kept (Cust-MCP-Edit-flows #1, States #3)", async () => {
    await render(localRow({ name: "postgres", transport: "stdio", command: "uvx", args: ["mcp-postgres"], env: { DATABASE_URL: "${zeros.secret}" } }));
    await menu("Edit");
    expect(host.querySelector<HTMLInputElement>("input[placeholder='e.g. context7']")!.closest("[data-slot='input-group']")).not.toBeNull();
    // Edit shows the logo without saying where it comes from (Cust-MCP-Edit-flows #1).
    expect(host.textContent).not.toContain("Logo found from the package.");
    expect(host.textContent).toContain("Values stay in this computer’s Keychain.");
    await act(async () => root.unmount());
    root = createRoot(host);
    await render(cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "user", repository: null, revision: 1,
      config: { name: "postgres", transport: "stdio", command: "uvx", args: ["mcp-postgres"], env: { DATABASE_URL: "${zeros.secret}" } },
      secrets: { env: ["DATABASE_URL"], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00Z",
    }], { editable: true })[0]!);
    await menu("Edit");
    expect(host.textContent).toContain("Stored securely.");
    expect(host.textContent).not.toContain("Keychain");
  });

  it("keeps a saved OAuth client secret unless it is removed", async () => {
    await render(localRow({ name: "crm", transport: "http", url: "https://crm.example/mcp", auth: "oauth", oauth_client_mode: "custom", oauth_client_id: "client" }));
    await menu("Edit");
    const secret = host.querySelector<HTMLInputElement>("input[type='password'][placeholder^='Leave blank']");
    expect(secret).not.toBeNull();
    expect(secret!.value).toBe("");
    await act(async () => button("Remove saved client secret")!.click());
    expect(button("Keep saved client secret")).toBeDefined();
    await act(async () => button("Save")!.click());
    expect((actions.onSaveConnection.mock.calls[0]![0] as Draft).clearOAuthClientSecret).toBe(true);
  });

  it("moves only after the inline confirm, and Cancel leaves it where it is", async () => {
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp" }), { placement: { checked: true, lock: null } });
    const box = section("Use")!.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(box.checked).toBe(true);
    await act(async () => box.click());
    expect(section("Use")!.textContent).toContain("Was on");
    expect(section("Use")!.textContent).toContain("docs will be saved to your Zeros account");
    expect(actions.onMove).not.toHaveBeenCalled();
    await act(async () => button("Cancel")!.click());
    expect(section("Use")!.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(true);
    expect(button("Move to Myself")).toBeUndefined();
    await act(async () => section("Use")!.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    await act(async () => button("Move to Myself")!.click());
    expect(actions.onMove).toHaveBeenCalledExactlyOnceWith(false, undefined);
    expect(button("Move to Myself")).toBeUndefined();
  });

  it("locks the choice with its reason, and hides it where it doesn't apply", async () => {
    await render(localRow({ name: "dev", transport: "http", url: "http://localhost:3000/mcp" }), { placement: { checked: true, lock: "Its address only works on this Mac." } });
    expect(section("Use")!.querySelector<HTMLInputElement>("input[type=checkbox]")!.disabled).toBe(true);
    expect(section("Use")!.textContent).toContain("Its address only works on this Mac.");
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp" }));
    expect(section("Use")!.querySelector("input[type=checkbox]")).toBeNull();
  });

  it("asks for a Myself server's keys again before moving it here, and Move waits for every one (D76)", async () => {
    const row = cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "user", repository: null, revision: 1,
      config: { name: "crm", transport: "http", url: "https://crm.example/mcp", auth: "header", header_name: "X-Key", env: { TENANT: "${zeros.secret}" }, headers: { "X-Key": "${zeros.secret}" } },
      secrets: { env: ["TENANT"], headers: ["X-Key"], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00Z",
    }], { editable: true })[0]!;
    await render(row, { placement: { checked: false, lock: null } });
    const storage = () => section("Use")!;
    expect(storage().querySelector("input[type=password]")).toBeNull();
    await act(async () => storage().querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    const confirm = storage().querySelector<HTMLElement>('[role="group"]')!;
    expect(confirm.getAttribute("aria-label")).toBe("Keep on this computer only?");
    expect(confirm.textContent).toContain("Enter TENANT and X-Key again; Zeros never sends them back.");
    const fields = [...confirm.querySelectorAll<HTMLInputElement>("input[type=password]")];
    expect(fields.map((field) => host.querySelector(`label[for="${field.id}"]`)!.textContent)).toEqual(["TENANT", "X-Key"]);
    expect(fields.every((field) => field.value === "")).toBe(true);
    expect(button("Keep on this computer only")!.disabled).toBe(true);
    await type(fields[0]!, "acme");
    expect(button("Keep on this computer only")!.disabled).toBe(true);
    await type(fields[1]!, "key-1");
    expect(button("Keep on this computer only")!.disabled).toBe(false);
    await act(async () => button("Keep on this computer only")!.click());
    expect(actions.onMove).toHaveBeenCalledExactlyOnceWith(true, { env: { TENANT: "acme" }, headers: { "X-Key": "key-1" } });
    // Typed keys don't outlive the confirm.
    await act(async () => storage().querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    expect([...storage().querySelectorAll<HTMLInputElement>("input[type=password]")].map((field) => field.value)).toEqual(["", ""]);
    await act(async () => button("Cancel")!.click());
    expect(storage().querySelector("input[type=password]")).toBeNull();
  });

  it("moves a Myself server without keys as before, with no fields", async () => {
    const row = cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "user", repository: null, revision: 1,
      config: { name: "docs", transport: "http", url: "https://docs.example/mcp" },
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00Z",
    }], { editable: true })[0]!;
    await render(row, { placement: { checked: false, lock: null } });
    await act(async () => section("Use")!.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    expect(section("Use")!.textContent).toContain("docs will be removed from your Zeros account, your cloud chats and your other computers. This computer keeps it.");
    expect(section("Use")!.querySelector("input[type=password]")).toBeNull();
    await act(async () => button("Keep on this computer only")!.click());
    expect(actions.onMove).toHaveBeenCalledExactlyOnceWith(true, undefined);
  });

  it("refuses an edit that points a Myself server at a command on this Mac (D19, D77)", async () => {
    const row = cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "user", repository: null, revision: 1,
      config: { name: "db", transport: "stdio", command: "npx", args: ["-y", "db-mcp"] },
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00Z",
    }], { editable: true })[0]!;
    await render(row);
    await menu("Edit");
    await type(host.querySelector<HTMLInputElement>("input[placeholder='npx -y @acme/mcp']")!, "./bin/db-mcp");
    await act(async () => button("Save")!.click());
    expect(host.querySelector("[role='alert']")!.textContent).toBe("Its command is a file on this Mac. Cloud chats can’t start it.");
    expect(actions.onSaveConnection).not.toHaveBeenCalled();
    // This computer keeps such a command.
    await act(async () => root.unmount());
    root = createRoot(host);
    await render(localRow({ name: "db", transport: "stdio", command: "npx", args: ["-y", "db-mcp"] }));
    await menu("Edit");
    await type(host.querySelector<HTMLInputElement>("input[placeholder='npx -y @acme/mcp']")!, "./bin/db-mcp");
    await act(async () => button("Save")!.click());
    expect(actions.onSaveConnection).toHaveBeenCalledOnce();
  });

  it("moves a Myself server here under a new name when this computer has one by its name (D29)", async () => {
    const row = cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "user", repository: null, revision: 1,
      config: { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" },
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00Z",
    }], { editable: true })[0]!;
    await render(row, { placement: { checked: false, lock: null }, moveDestination: { place: "This computer", servers: [{ name: "Linear", transport: "http", url: "https://mcp.linear.app/mcp" }] } });
    await act(async () => section("Use")!.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    expect(section("Use")!.textContent).toContain("This computer already has a server named Linear. Give this one a new name to move it.");
    expect(button("Keep on this computer only")).toBeUndefined();
    expect(section("Use")!.querySelector<HTMLInputElement>("input[aria-label='New name']")!.value).toBe("linear-personal");
    await act(async () => button("Rename and move")!.click());
    expect(actions.onMove).toHaveBeenCalledExactlyOnceWith(true, undefined, "linear-personal");
  });

  it("keeps a command server whose command is a file on this Mac here, with a lock and the reason (D77, Cust-MCP-Repos #2)", async () => {
    await render(localRow({ name: "fs", transport: "stdio", command: "/usr/local/bin/fs-mcp" }), { placement: { checked: true, lock: "Its command is a file on this Mac.", fixed: true } });
    expect(section("Use")!.querySelector("input[type=checkbox]")).toBeNull();
    expect(section("Use")!.querySelector("[data-mcp-placement-locked]")!.getAttribute("aria-label")).toBe("This computer only, locked");
    expect(section("Use")!.textContent).toContain("Its command is a file on this Mac.");
    expect(button("Move")).toBeUndefined();
  });

  describe("an organization server", () => {
    const shared = (extra: Partial<CloudMcpExtension> = {}) => cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "organization", repository: null, revision: 1,
      config: { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth" },
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: false, updatedAt: "2026-01-01T00:00:00Z", oauth: { status: "connected" },
      use: true, usedIn: { excluded: ["acme/old"] }, accountRepositories: [], ...extra,
    }], { editable: true })[0]!;
    const repositories = { data: [{ value: "acme/app", label: "acme/app" }, { value: "acme/old", label: "acme/old" }], error: null };
    const switches = () => [...section("Use")!.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    const boxes = () => [...usedInList()!.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];

    it("gives a member their own Use switch, their own account, and Used in to read (Cust-MCP-Roles #2, D72 A)", async () => {
      await render(shared(), { repositories, tools: ["search", "update"] });
      expect(switches().map((node) => [node.getAttribute("aria-label"), node.disabled])).toEqual([["Use notion", false]]);
      await act(async () => switches()[0]!.click());
      expect(actions.onUse).toHaveBeenCalledExactlyOnceWith(false);
      expect(actions.onToggle).not.toHaveBeenCalled();
      // D72 A: members see where it is not used, read-only; admins choose it.
      expect(section("Repositories")!.textContent).toContain("All but acme/old");
      expect(section("Repositories")!.textContent).toContain("Set by whoever manages it");
      await openUsedIn();
      expect(boxes().map((box) => [box.checked, box.disabled])).toEqual([[true, true], [false, true]]);
      await act(async () => boxes()[0]!.click());
      expect(actions.onUsedIn).not.toHaveBeenCalled();
      expect(section("Account")).toBeUndefined();
      expect(section("Your account")!.textContent).toContain("Each member signs in with their own account.");
      expect(section("Your account")!.textContent).toContain("Signed in");
      // A control plane that keeps no member rules: the limits are the admins' alone.
      expect(section("Tools")!.textContent).toContain("Set by admins");
      expect(section("Tools")!.textContent).not.toContain("stricter");
    });

    it("gives a member no Repositories card while the server is used in every repository (Cust-MCP-Roles #2)", async () => {
      await render(shared({ usedIn: { excluded: [] } }), { repositories, tools: ["search"] });
      expect(section("Repositories")).toBeUndefined();
      expect(host.textContent).not.toContain("Set by whoever manages it");
      // Only some repositories: members read where it is not used (D72 A).
      await render(shared({ usedIn: { excluded: [], newRepositories: false, included: ["acme/app"] } }), { repositories, tools: ["search"] });
      expect(section("Repositories")!.textContent).toContain("Set by whoever manages it");
    });

    describe("a member's own stricter tool rules (U9, Cust-MCP-Roles #2)", () => {
      const notion = { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth", tool_permissions: { v: 1, defaults: { changes: "ask" } } };
      const groups = () => [...host.querySelector('[aria-label="Tool groups"]')!.querySelectorAll<HTMLElement>('[role="radiogroup"]')];
      const toolGroup = (name: string) => host.querySelector<HTMLElement>(`li [role='radiogroup'][aria-label='${name}']`)!;
      const segments = (group: HTMLElement) => [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
        .map((node) => [node.textContent, node.getAttribute("aria-checked") === "true", node.getAttribute("aria-disabled") === "true" || node.disabled]);
      const pick = (group: HTMLElement, label: string) => act(async () => [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((node) => node.textContent === label)!.click());

      it("lets a member choose up to the admins' level and never past it, showing that level", async () => {
        await render(shared({ config: notion, memberToolPermissions: null }), { repositories, tools: ["search", "update"], readOnlyTools: ["search"] });
        expect(section("Tools")!.textContent).toContain("Admins set the most it can do. You can make it stricter.");
        expect(groups().map(segments)).toEqual([
          [["Off", false, false], ["Ask", false, false], ["Allow", true, false]],
          [["Off", false, false], ["Ask", true, false], ["Allow", false, true]],
        ]);
        expect(host.querySelector('[aria-label="Tool groups"]')!.textContent).toContain("Admins allow Ask at most");
        expect(segments(toolGroup("Update"))).toEqual([["Off", false, false], ["Ask", true, false], ["Allow", false, true]]);
        // Allow past the admins' Ask does nothing.
        await pick(groups()[1]!, "Allow");
        expect(actions.onMemberToolRules).not.toHaveBeenCalled();
        await pick(groups()[1]!, "Off");
        expect(actions.onMemberToolRules).toHaveBeenLastCalledWith({ v: 1, defaults: { changes: "off" } });
        await pick(toolGroup("Search"), "Ask");
        expect(actions.onMemberToolRules).toHaveBeenLastCalledWith({ v: 1, tools: { search: "ask" } });
        expect(actions.onToolGroupChange).not.toHaveBeenCalled();
        expect(actions.onToolChange).not.toHaveBeenCalled();
      });

      it("shows the member's own rules where they are stricter, and clears one set back to the admins' level", async () => {
        await render(shared({ config: notion, memberToolPermissions: { v: 1, defaults: { read_only: "ask" }, tools: { update: "off" } } }),
          { repositories, tools: ["search", "update"], readOnlyTools: ["search"] });
        expect(groups().map((group) => group.querySelector('[aria-checked="true"]')!.textContent)).toEqual(["Ask", "Ask"]);
        expect(segments(toolGroup("Search"))).toEqual([["Off", false, false], ["Ask", true, false], ["Allow", false, false]]);
        expect(segments(toolGroup("Update"))).toEqual([["Off", true, false], ["Ask", false, false], ["Allow", false, true]]);
        await pick(toolGroup("Update"), "Ask");
        expect(actions.onMemberToolRules).toHaveBeenLastCalledWith({ v: 1, defaults: { read_only: "ask" } });
        await pick(groups()[0]!, "Allow");
        expect(actions.onMemberToolRules).toHaveBeenLastCalledWith({ v: 1, tools: { update: "off" } });
      });

      it("keeps everything fixed while offline or saving", async () => {
        await render(shared({ config: notion, memberToolPermissions: null }), { repositories, tools: ["search"], locked: "You’re offline." });
        expect([...host.querySelectorAll<HTMLButtonElement>('[aria-label="Tool groups"] [role="radio"]')].every((node) => node.disabled)).toBe(true);
      });
    });

    it("offers an admin Off, Ask and Allow by group on a shared server that lists only Off tools (B16, Q9)", async () => {
      await render(shared({ canEdit: true, config: { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth", disabled_tools: ["update"] } }),
        { repositories, tools: ["search", "update"] });
      const groupControls = [...host.querySelector('[aria-label="Tool groups"]')!.querySelectorAll('[role="radiogroup"]')];
      expect(groupControls.map((group) => [group.textContent, group.querySelector('[aria-checked="true"]')!.textContent]))
        .toEqual([["OffAskAllow", "Allow"], ["OffAskAllow", "Allow"]]);
      const toolControls = [...section("Tools")!.querySelectorAll("li [role='radiogroup']")];
      expect(toolControls.map((group) => group.querySelector('[aria-checked="true"]')!.textContent)).toEqual(["Allow", "Off"]);
      // Members read the limits but can't change them.
      await render(shared({ config: { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth", tool_permissions: { v: 1, defaults: { changes: "ask" } } } }),
        { repositories, tools: ["search"] });
      // Members read the limits as locked modes (Cust-MCP-Roles #2).
      expect(host.querySelector('[aria-label="Tool groups"] [role="radiogroup"]')).toBeNull();
      expect(section("Tools")!.querySelector("li [role='radiogroup']")).toBeNull();
      expect([...host.querySelectorAll('[aria-label="Tool groups"] [data-mcp-tool-locked]')].map((node) => node.textContent)).toEqual(["Allow", "Ask"]);
      expect([...section("Tools")!.querySelectorAll("li [data-mcp-tool-locked]")].map((node) => node.textContent)).toEqual(["Ask"]);
    });

    it("shows Off for you while the member's own copy is off, and says why (D57)", async () => {
      await render(shared({ use: true, offByCopy: true }), { repositories });
      expect(section("Use")!.textContent).toContain("Off for you while your own notion is off");
      expect(switches().map((node) => [node.getAttribute("aria-checked"), node.disabled])).toEqual([["false", true]]);
      await act(async () => switches()[0]!.click());
      expect(actions.onUse).not.toHaveBeenCalled();
    });

    it("shows a member's turn-off, and an admin's turn-off for everyone", async () => {
      await render(shared({ use: false }), { repositories });
      expect(section("Use")!.textContent).toContain("Off for you");
      expect(switches()[0]!.getAttribute("aria-checked")).toBe("false");
      await render(shared({ config: { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth", enabled: false } }), { repositories });
      expect(section("Use")!.textContent).toContain("An admin turned it off for everyone.");
      expect(switches()[0]!.disabled).toBe(true);
    });

    it("gives an admin their own Use, then Share with members, and lets them choose its repositories (Q5 A, D82 A)", async () => {
      await render(shared({ canEdit: true }), { repositories });
      // Their own Use comes first, for their own chats; Share with members is for everyone.
      expect(switches().map((node) => [node.getAttribute("aria-label"), node.getAttribute("aria-checked")])).toEqual([
        ["Use notion", "true"], ["Share notion with everyone", "true"]]);
      expect(section("Use")!.textContent).toContain("For your own chats");
      expect(section("Use")!.textContent).toContain("Everyone in Acme gets it in new chats");
      // Their own Use turns it off for them alone, not for everyone.
      await act(async () => switches()[0]!.click());
      expect(actions.onUse).toHaveBeenCalledExactlyOnceWith(false);
      expect(actions.onToggle).not.toHaveBeenCalled();
      // Used in sits under the switches for everyone, not in its own card.
      expect(section("Repositories")).toBeUndefined();
      expect(section("Use")!.textContent).toContain("Shared for these repositories");
      await act(async () => switches()[1]!.click());
      expect(actions.onToggle).toHaveBeenCalledExactlyOnceWith(false);
      await openUsedIn();
      // The list is titled (Cust-MCP-Repos #1).
      expect(usedInList()!.querySelector("[data-mcp-used-in-title]")!.textContent).toBe("Use notion in");
      await act(async () => boxes()[0]!.click());
      await act(async () => boxes()[1]!.click());
      expect(actions.onUsedIn.mock.calls).toEqual([["acme/app", false], ["acme/old", true]]);
    });

    it("offers New repositories under the list, sending the repositories shown as used (Cust-MCP-Repos #1)", async () => {
      const mine = (usedIn: NonNullable<CloudMcpExtension["usedIn"]>) => shared({ owner: "user", canEdit: true, usedIn });
      const newBox = () => usedInList()!.querySelector<HTMLInputElement>("[data-mcp-used-in-new] input[type=checkbox]");
      await render(mine({ excluded: ["acme/old"], included: [], newRepositories: true }), { repositories });
      await openUsedIn();
      expect(newBox()!.checked).toBe(true);
      expect(newBox()!.closest("label, div")!.textContent).toContain("New repositories");
      await act(async () => newBox()!.click());
      expect(actions.onUsedInNew).toHaveBeenCalledExactlyOnceWith(false, ["acme/app"]);
      // Off: only the named ones are used, and the row says so.
      await render(mine({ excluded: [], included: ["acme/app"], newRepositories: false }), { repositories });
      expect(section("Repositories")!.textContent).toContain("Only these repositories");
      expect(section("Repositories")!.querySelector("button[aria-label^='Used in']")!.getAttribute("aria-label")).toBe("Used in: acme/app");
      expect(boxes().map((box) => box.checked)).toEqual([true, false, false]);
      await act(async () => newBox()!.click());
      expect(actions.onUsedInNew).toHaveBeenLastCalledWith(true, ["acme/app"]);
      // A control plane before it: no row. A member reads it.
      await render(mine({ excluded: [] }), { repositories });
      expect(newBox()).toBeNull();
      await render(shared({ usedIn: { excluded: [], included: ["acme/app"], newRepositories: false } }), { repositories });
      expect(newBox()!.disabled).toBe(true);
      expect(section("Repositories")!.textContent).toContain("Set by whoever manages it");
    });

    it("shows a member's Use as On while admins require it (D81)", async () => {
      await render(shared({ required: true }), { repositories });
      // A fixed On with a lock, not a switch that never moves (Cust-MCP-Roles #2).
      expect(switches()).toHaveLength(0);
      expect(section("Use")!.querySelector("[data-mcp-required]")!.textContent).toBe("On");
      expect(section("Use")!.textContent).toContain("Required by admins");
      await render(shared({ required: false }), { repositories });
      expect(switches()[0]!.disabled).toBe(false);
      expect(section("Use")!.textContent).not.toContain("Required by");
    });

    it("lets an admin choose whether members can turn it off, under its switch for everyone (D81)", async () => {
      await render(shared({ canEdit: true, required: false }), { repositories });
      expect(switches().map((node) => [node.getAttribute("aria-label"), node.getAttribute("aria-checked")])).toEqual([
        ["Use notion", "true"], ["Share notion with everyone", "true"], ["Members can turn notion off", "true"]]);
      await act(async () => switches()[2]!.click());
      expect(actions.onRequired).toHaveBeenCalledExactlyOnceWith(true);
      // Required holds for admins too: their own Use stays on (the control plane refuses it).
      await render(shared({ canEdit: true, required: true }), { repositories });
      expect(switches().map((node) => [node.getAttribute("aria-checked"), node.disabled])).toEqual([["true", true], ["true", false], ["false", false]]);
      expect(section("Use")!.textContent).not.toContain("Required by");
      await act(async () => switches()[2]!.click());
      expect(actions.onRequired).toHaveBeenLastCalledWith(false);
      // A control plane before this choice sends no `required`: no switch.
      await render(shared({ canEdit: true }), { repositories });
      expect(switches()).toHaveLength(2);
    });

    it("shows an admin's own turn-off, which they turn on again (Q5 A)", async () => {
      await render(shared({ canEdit: true, use: false }), { repositories });
      expect(switches().map((node) => [node.getAttribute("aria-label"), node.getAttribute("aria-checked")])).toEqual([
        ["Use notion", "false"], ["Share notion with everyone", "true"]]);
      expect(section("Use")!.textContent).toContain("Off for you");
      await act(async () => switches()[0]!.click());
      expect(actions.onUse).toHaveBeenCalledExactlyOnceWith(true);
    });

    it("tells an admin each member signs in, and what tool limits mean (Cust-MCP-Roles #1)", async () => {
      await render(shared({ canEdit: true }), { repositories, tools: ["search", "update"] });
      const accounts = section("Accounts")!;
      expect(accounts.textContent).toContain("Each member signs in");
      expect(accounts.textContent).toContain("With their own notion account");
      expect(accounts.querySelector("[data-mcp-each-member]")!.textContent).toBe("Required");
      // Signed in already: nothing for the admin to do here.
      expect(accounts.textContent).not.toContain("Signed in");
      expect(section("Tools")!.querySelector("h3")!.textContent).toBe("ToolsThe most members get; they can make it stricter");
      // Not signed in: the admin's own sign-in follows.
      await render(shared({ canEdit: true, oauth: { status: "needs-auth" } }), { repositories });
      expect(section("Accounts")!.textContent).toContain("Not signed in");
      await act(async () => button("Sign in")!.click());
      expect(actions.onSignIn).toHaveBeenCalledOnce();
    });

    it("shows a server an admin removed with only what it was (Cust-MCP-Roles #3)", async () => {
      await render(shared(), { repositories, tools: ["search"], removed: true });
      expect(host.querySelector("[data-mcp-status]")!.textContent).toBe("Removed");
      expect(host.querySelector("button[aria-label^='More for']")).toBeNull();
      expect(host.querySelector('[role="status"]')!.textContent).toBe("An admin removed notion. Agents stop using it in new chats.");
      expect(section("Use")).toBeUndefined();
      expect(section("Your account")).toBeUndefined();
      expect(section("Tools")).toBeUndefined();
      expect(host.querySelector('[role="switch"]')).toBeNull();
      const facts = Object.fromEntries([...host.querySelectorAll("dl > div")].map((fact) => [fact.querySelector("dt")!.textContent, fact.querySelector("dd")!.textContent]));
      expect(facts["Available to"]).toBe("Nobody");
      expect(facts.URL).toBeUndefined();
    });

    it("waits for the repositories quietly, and says when they can't load", async () => {
      await render(shared({ canEdit: true }), { repositories: { data: undefined, error: null } });
      await openUsedIn();
      expect(usedInList()!.querySelector('[aria-busy="true"]')).not.toBeNull();
      await render(shared({ canEdit: true }), { repositories: { data: undefined, error: "Couldn’t load repositories." } });
      expect(usedInList()!.querySelector('[role="alert"]')!.textContent).toBe("Couldn’t load repositories.");
    });

    it("keeps the single switch for a control plane without member choices, and no Used in for a repository server", async () => {
      await render(shared({ use: undefined, usedIn: undefined, canEdit: true }));
      expect(switches().map((node) => node.getAttribute("aria-label"))).toEqual(["Use notion"]);
      await act(async () => switches()[0]!.click());
      expect(actions.onToggle).toHaveBeenCalledExactlyOnceWith(false);
      expect(section("Repositories")).toBeUndefined();
      await render(shared({ repository: "acme/app" }));
      expect(section("Repositories")).toBeUndefined();
    });

    it("gives your own server the same Used in, which you change (D85)", async () => {
      const mine = (extra: Partial<CloudMcpExtension> = {}) => shared({ owner: "user", canEdit: true, ...extra });
      await render(mine(), { repositories });
      // Your own server has one Use switch: no member turn-off, no share.
      expect(switches().map((node) => node.getAttribute("aria-label"))).toEqual(["Use notion"]);
      expect(section("Repositories")!.textContent).toContain("All but acme/old");
      expect(section("Repositories")!.textContent).toContain("Turn it off for single repositories");
      await openUsedIn();
      expect(usedInList()!.querySelector("[data-mcp-used-in-title]")!.textContent).toBe("Use notion in");
      expect(boxes().map((box) => [box.checked, box.disabled])).toEqual([[true, false], [false, false]]);
      await act(async () => boxes()[0]!.click());
      expect(actions.onUsedIn).toHaveBeenCalledExactlyOnceWith("acme/app", false);
      // Offline reads it; a repository server has none.
      await render(mine(), { repositories, locked: "Offline · using saved settings" });
      expect(boxes().length).toBe(2);
      expect(boxes().every((box) => box.disabled)).toBe(true);
      await render(mine({ repository: "acme/app" }), { repositories });
      expect(section("Repositories")).toBeUndefined();
    });

    describe("several accounts (Cust-MCP-Accounts, Cust-MCP-States #2, Cust-MCP-Repos #1)", () => {
      const acme = { id: "22222222-2222-4222-8222-222222222222", label: "Acme", identity: "ada@acme.example", isDefault: true, status: "connected" as const };
      const personal = { id: "33333333-3333-4333-8333-333333333333", label: "Personal", identity: "ada@example.test", isDefault: false, status: "connected" as const };
      const two = () => shared({ accounts: [personal, acme], accountRepositories: [{ repository: "acme/app", accountId: personal.id }] });
      const accountRow = (id: string) => host.querySelector<HTMLElement>(`[data-mcp-account="${id}"]`)!;
      const accountMenu = async (id: string, item?: string) => {
        const trigger = accountRow(id).querySelector<HTMLButtonElement>("button[aria-label^='More for']")!;
        await act(async () => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
        const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        if (item) await act(async () => items.find((node) => node.textContent === item)!.click());
        else await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
        return items.map((node) => node.textContent);
      };

      it("lists a member's own accounts, Default first, with the address, the repositories each is used in and a Default pill", async () => {
        await render(two(), { repositories, accounts: true });
        const list = section("Your accounts")!;
        // A member's own accounts carry no count (Cust-MCP-Roles #2).
        expect(list.querySelector("h3")!.textContent).toBe("Your accounts");
        expect([...list.querySelectorAll("[data-mcp-account]")].map((node) => node.getAttribute("data-mcp-account"))).toEqual([acme.id, personal.id]);
        expect(accountRow(acme.id).textContent).toContain("Acme");
        expect(accountRow(acme.id).textContent).toContain("ada@acme.example");
        expect(accountRow(acme.id).querySelector("[data-mcp-account-default]")!.textContent).toBe("Default");
        // Each is the member's own sign-in (Cust-MCP-Roles #2).
        expect(accountRow(acme.id).textContent).toContain("ada@acme.example · your own sign-in");
        expect(accountRow(personal.id).textContent).toContain("ada@example.test · your own sign-in · used in app");
        expect(accountRow(personal.id).querySelector("[data-mcp-account-default]")).toBeNull();
        // The single sign-in row gives way to the list.
        expect(list.textContent).not.toContain("Signed in");
        await act(async () => button("Add account")!.click());
        expect(accountActions.onAdd).toHaveBeenCalledOnce();
        expect(host.querySelector("[data-mcp-add-account-waiting]")).toBeNull();
      });

      it("names the repositories that fall to the Default, leaving out those Used in turns off (Cust-MCP-Drawer #1)", async () => {
        const three = { data: [...repositories.data, { value: "acme/web", label: "acme/web" }], error: null };
        await render(two(), { repositories: three, accounts: true });
        expect(accountRow(acme.id).textContent).toContain("ada@acme.example · your own sign-in · used in web");
        expect(accountRow(personal.id).textContent).toContain("used in app");
      });

      it("says whose sign-in Add account waits for (Cust-MCP-Signin #1)", async () => {
        await render(two(), { repositories, accounts: true, signInWaitingFor: "Figma" });
        expect(button("Add account")!.disabled).toBe(true);
        expect(host.querySelector("[data-mcp-add-account-waiting]")!.textContent).toBe("Finish Figma’s sign-in first");
      });

      it("offers Set as default, Use for repositories…, Rename, Reconnect and Sign out, and the Default no Set as default (Cust-MCP-States #2)", async () => {
        await render(two(), { repositories, accounts: true });
        expect(await accountMenu(personal.id)).toEqual(["Set as default", "Use for repositories…", "Rename", "Reconnect", "Sign out"]);
        expect(await accountMenu(acme.id)).toEqual(["Rename", "Reconnect", "Sign out"]);
        await accountMenu(personal.id, "Set as default");
        expect(accountActions.onMakeDefault).toHaveBeenCalledExactlyOnceWith(personal.id);
        await accountMenu(personal.id, "Reconnect");
        expect(accountActions.onSignIn).toHaveBeenCalledExactlyOnceWith(personal.id);
        // Signing out of one of several accounts removes it.
        await accountMenu(personal.id, "Sign out");
        expect(accountActions.onRemove).toHaveBeenCalledExactlyOnceWith(personal.id);
        expect(host.querySelector("[data-mcp-only-account]")).toBeNull();
      });

      it("picks the repositories an account is used in from a popover, naming the account that holds one now (Cust-MCP-Accounts #1)", async () => {
        await render(two(), { repositories, accounts: true });
        await accountMenu(personal.id, "Use for repositories…");
        // A popover over the drawer, not a checklist inside the card.
        expect(host.querySelector("[data-mcp-account-repositories]")).toBeNull();
        const group = document.querySelector<HTMLElement>("[data-mcp-account-repositories]")!;
        expect(group.textContent).toContain("Use Personal in");
        const boxes = [...group.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
        expect(boxes.map((box) => box.checked)).toEqual([true, false]);
        expect(group.textContent).toContain("Other repositories use the default. Ticking one moves it from another account.");
        expect([...group.querySelectorAll("button")].map((node) => node.textContent)).not.toContain("Done");
        await act(async () => boxes[1]!.click());
        expect(accountActions.onRepository).toHaveBeenCalledExactlyOnceWith(personal.id, "acme/old", true);
        await act(async () => boxes[0]!.click());
        expect(accountActions.onRepository).toHaveBeenLastCalledWith(personal.id, "acme/app", false);
        await act(async () => { group.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
        expect(document.querySelector("[data-mcp-account-repositories]")).toBeNull();
      });

      it("renames an account, and an empty name clears it", async () => {
        await render(two(), { repositories, accounts: true });
        await accountMenu(personal.id, "Rename");
        const input = accountRow(personal.id).querySelector<HTMLInputElement>("input")!;
        await type(input, "Home");
        await act(async () => button("Save")!.click());
        expect(accountActions.onRename).toHaveBeenCalledExactlyOnceWith(personal.id, "Home");
        await accountMenu(personal.id, "Rename");
        await type(accountRow(personal.id).querySelector<HTMLInputElement>("input")!, "  ");
        await act(async () => button("Save")!.click());
        expect(accountActions.onRename).toHaveBeenLastCalledWith(personal.id, null);
      });

      it("confirms removing the only account inline and signs it out instead (Cust-MCP-Accounts #2)", async () => {
        await render(shared({ accounts: [{ ...acme, status: "needs-auth" }] }), { repositories, accounts: true });
        expect(accountRow(acme.id).textContent).toContain("ada@acme.example · your own sign-in · Not signed in");
        expect(await accountMenu(acme.id)).toEqual(["Rename", "Sign in", "Sign out"]);
        await accountMenu(acme.id, "Sign out");
        expect(accountActions.onRemove).not.toHaveBeenCalled();
        const confirm = host.querySelector<HTMLElement>("[data-mcp-only-account]")!;
        expect(confirm.textContent).toContain("This is notion’s only account. Agents lose its tools until you sign in again.");
        // Sign out is the destructive button, and Add account waits under the confirm.
        expect(button("Sign out")!.className).toContain("bg-red-solid");
        expect(button("Add account")).toBeUndefined();
        await act(async () => button("Cancel")!.click());
        expect(host.querySelector("[data-mcp-only-account]")).toBeNull();
        await accountMenu(acme.id, "Sign out");
        await act(async () => button("Sign out")!.click());
        expect(accountActions.onSignOut).toHaveBeenCalledExactlyOnceWith(acme.id);
      });

      it("keeps the single sign-in row until the person has an account, and for a page without account actions", async () => {
        await render(shared({ accounts: [] }), { repositories, accounts: true });
        expect(section("Your account")!.textContent).toContain("Signed in");
        expect(host.querySelector("[data-mcp-account]")).toBeNull();
        await render(two(), { repositories });
        expect(section("Your account")).toBeDefined();
        expect(host.querySelector("[data-mcp-account]")).toBeNull();
      });

      it("lists a This computer server's accounts from the local store, naming this computer's repositories", async () => {
        const server = { name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "oauth", credential_id: "44444444-4444-4444-8444-444444444444" };
        const localAccounts: LocalMcpAccounts = {
          accounts: [{ ...personal, status: "needs-auth" }, acme],
          accountRepositories: [{ repository: "repo-1", accountId: personal.id }],
          repositories: [{ value: "repo-1", label: "app" }, { value: "repo-2", label: "site" }],
        };
        await render(localRow(server), { accounts: true, localAccounts });
        const list = section("Accounts")!;
        expect([...list.querySelectorAll("[data-mcp-account]")].map((node) => node.getAttribute("data-mcp-account"))).toEqual([acme.id, personal.id]);
        expect(accountRow(personal.id).textContent).toContain("ada@example.test · Not signed in · used in app");
        expect(accountRow(acme.id).textContent).not.toContain("used in");
        // With This computer's Used in, the Default names the repositories that fall to it.
        await render(localRow(server), { accounts: true, localAccounts, localUsedIn: [
          { repository: "/src/app", label: "app", used: true }, { repository: "/src/site", label: "site", used: true }, { repository: "/src/old", label: "old", used: false },
        ] });
        expect(accountRow(acme.id).textContent).toContain("ada@acme.example · used in site");
        expect(await accountMenu(personal.id)).toEqual(["Set as default", "Use for repositories…", "Rename", "Sign in", "Sign out"]);
        await accountMenu(personal.id, "Use for repositories…");
        const boxes = [...document.querySelectorAll<HTMLInputElement>("[data-mcp-account-repositories] input[type=checkbox]")];
        expect(boxes.map((box) => box.checked)).toEqual([true, false]);
        await act(async () => boxes[1]!.click());
        expect(accountActions.onRepository).toHaveBeenCalledExactlyOnceWith(personal.id, "repo-2", true);
        // Not read yet, or no account actions: the single sign-in row.
        await render(localRow(server), { accounts: true });
        expect(host.querySelector("[data-mcp-account]")).toBeNull();
      });

      it("gives an admin their own accounts under Each member signs in (Cust-MCP-Roles #1)", async () => {
        await render(shared({ canEdit: true, accounts: [acme] }), { repositories, accounts: true });
        const list = section("Accounts")!;
        expect(list.textContent).toContain("Each member signs in");
        expect(list.querySelector(`[data-mcp-account="${acme.id}"]`)).not.toBeNull();
      });
    });

    it("shows the account a repository signs in with in a repository view", async () => {
      const accounts = [{ id: "22222222-2222-4222-8222-222222222222", label: null, identity: "ada@example.test", isDefault: true, status: "connected" as const }];
      await render(shared({ accounts }), { repository: "acme/app", repositories });
      const trigger = section("Your account")!.querySelector<HTMLButtonElement>('[aria-label="Account in acme/app"]')!;
      expect(trigger.textContent).toContain("ada@example.test · Default");
      await render(shared({ accounts }), { repositories });
      expect(section("Your account")!.querySelector('[aria-label="Account in acme/app"]')).toBeNull();
    });
  });

  it("shows the command and its last output when a command server couldn't start, and opens its logs (States #4, Accounts #3)", async () => {
    const failure = { at: "2026-12-16T10:00:00.000Z", detail: "The command exited with code 1.", lines: ["npm ERR! code ENOTFOUND", "npm ERR! network request failed"] };
    const row = localRows({ servers: [{ name: "playwright", transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp"] }],
      gateway: undefined, view: "local", storage: "local", canEdit: true, logs: [{ name: "playwright", failure }] })[0]!;
    // The page offers no check for a command: a chat starts it, so Retry starts it again.
    await render(row, { without: ["onCheck"] });
    const status = section("Status")!;
    expect(status.querySelector('[role="status"]')!.textContent).toBe("Couldn’t start");
    expect(status.textContent).toContain("The command exited with code 1.");
    expect(status.querySelector("[data-mcp-log]")!.textContent).toBe("$ npx -y @playwright/mcp\nnpm ERR! code ENOTFOUND\nnpm ERR! network request failed");
    // A red error icon leads the status, and Retry carries its icon (States #4).
    expect(status.querySelector("[data-mcp-status-icon] svg, svg[data-mcp-status-icon]")!.getAttribute("class")).toContain("text-red-text");
    expect(button("Retry")!.querySelector("svg")).not.toBeNull();
    // Open logs only where this Mac keeps a log for the server.
    expect(await menuItems()).not.toContain("Open logs");
    const onOpenLogs = vi.fn();
    await act(async () => root.render(createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
      createElement(McpServerDrawerContent, { row: { ...row, logPath: "/logs/playwright.log" }, organizationName: null, busy: false, signingIn: false, signInWaiting: false,
        actions: { ...(actions as unknown as McpServerDrawerActions), onOpenLogs } }))));
    expect(await menuItems()).toEqual(["Edit", "Reconnect", "Copy configuration", "Open logs", "Remove Playwright"]);
    await menu("Open logs");
    expect(onOpenLogs).toHaveBeenCalledOnce();
  });

  it("shows a Zeros server's output from a connected cloud workspace in the drawer, for members too (U11, Accounts #3)", async () => {
    const row = cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "organization", repository: null, revision: 1,
      config: { name: "shared", transport: "stdio", command: "npx", args: ["shared-mcp"] },
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: false, updatedAt: "2026-01-01T00:00:00Z",
    }], { editable: true })[0]!;
    // No connected cloud workspace keeps logs: nothing to open.
    await render(row, { cloudLogs: { places: [], read: vi.fn() } });
    expect(await menuItems()).toEqual(["Reconnect", "Copy configuration"]);

    const read = vi.fn(async (key: string) => key.endsWith("/one")
      ? { lines: ["npm warn deprecated", "listening on stdio"], updatedAt: "2026-12-16T10:00:00.000Z" }
      : { lines: [], updatedAt: null });
    const places = [{ key: "cloud://org/one", label: "atlanta" }, { key: "cloud://org/two", label: "boston" }];
    await render(row, { cloudLogs: { places, read } });
    expect(await menuItems()).toEqual(["Reconnect", "Copy configuration", "Open logs"]);
    await menu("Open logs");
    const logs = section("Logs")!;
    expect(read).toHaveBeenCalledWith("cloud://org/one");
    expect(logs.querySelector("[data-mcp-log]")!.textContent).toBe("npm warn deprecated\nlistening on stdio");
    // Several workspaces: pick the one to read.
    expect(logs.querySelector<HTMLButtonElement>('[aria-label="Workspace"]')!.textContent).toContain("atlanta");
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-label='Close logs']")!.click());
    expect(section("Logs")).toBeUndefined();
  });

  it("says when a cloud workspace has no output for a server, and offers Retry when it can't be read (U11)", async () => {
    const row = cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "user", repository: null, revision: 1,
      config: { name: "mine", transport: "stdio", command: "npx", args: ["mine-mcp"] },
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: "2026-01-01T00:00:00Z",
    }], { editable: true })[0]!;
    let fail = true;
    const read = vi.fn(async () => { if (fail) throw new Error("Cloud workspace is disconnected"); return { lines: [], updatedAt: null }; });
    await render(row, { cloudLogs: { places: [{ key: "cloud://org/one", label: "atlanta" }], read } });
    await menu("Open logs");
    expect(section("Logs")!.textContent).toContain("Couldn’t read the logs.");
    expect(section("Logs")!.querySelector('[aria-label="Workspace"]')).toBeNull();
    fail = false;
    await act(async () => button("Retry")!.click());
    expect(section("Logs")!.textContent).toContain("No output yet");
  });

  it("offers Edit, Reconnect, Copy configuration and Remove <name>, and copies no secret values", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    vi.stubGlobal("isSecureContext", true);
    await render(localRow({ name: "linear", transport: "http", url: "https://mcp.linear.app/mcp", auth: "header", headers: { Authorization: "Bearer s3cret" } }));
    // A catalog server keeps its product name when it wasn't renamed.
    expect(host.querySelector("h2 .truncate")!.textContent).toBe("Linear");
    expect(await menuItems()).toEqual(["Edit", "Reconnect", "Copy configuration", "Remove Linear"]);
    await menu("Reconnect");
    expect(actions.onRetry).toHaveBeenCalledOnce();
    await menu("Copy configuration");
    expect(writeText).toHaveBeenCalledOnce();
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(JSON.parse(copied)).toEqual({ mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: "" } } } });
  });

  // ── A server saved without sign-in whose check says it needs one ──

  const FLORA = { name: "FLORA", transport: "http", url: "https://agents.flora.ai/mcp" };
  const checkedAt = "2026-12-17T05:00:00Z";
  const needsSignIn = {
    "This computer": () => localRows({ servers: [FLORA], gateway: { running: true, error: null, servers: [] }, view: "local", storage: "local", canEdit: true,
      lastCheck: { flora: { status: "needs-auth", checkedAt } } })[0]!,
    "a checkout": () => localRows({ servers: [FLORA], gateway: { running: true, error: null, servers: [] }, view: "repo:/repos/app", storage: "repo-local",
      repoRoot: "/repos/app", canEdit: true, lastCheck: { flora: { status: "needs-auth", checkedAt } } })[0]!,
    Myself: () => cloudRows([{ id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "user", repository: null, revision: 1, config: FLORA,
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: checkedAt, lastCheck: { status: "needs-auth", checkedAt } }], { editable: true })[0]!,
    "an organization admin": () => cloudRows([{ id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "organization", repository: null, revision: 1, config: FLORA,
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: true, updatedAt: checkedAt, lastCheck: { status: "needs-auth", checkedAt } }], { editable: true })[0]!,
  };

  it.each(Object.keys(needsSignIn) as (keyof typeof needsSignIn)[])("offers Sign in in the status card when %s's check says it needs sign-in", async (place) => {
    const row = needsSignIn[place]();
    expect(row.server.auth).toBeUndefined();
    await render(row);
    const status = section("Status")!;
    // An organization's server asks each member for their own account.
    expect(status.textContent).toContain(place === "an organization admin" ? "Sign in with your account" : "Sign-in needed");
    expect(status.textContent).toContain("Connect your account to use this server.");
    const signIn = [...status.querySelectorAll("button")].find((node) => node.textContent === "Sign in")!;
    expect(signIn.disabled).toBe(false);
    await act(async () => signIn.click());
    expect(actions.onSignIn).toHaveBeenCalledOnce();
    // One next step: the check already answered.
    expect([...status.querySelectorAll("button")].map((node) => node.textContent)).toEqual(["Sign in"]);
  });

  it("tells a member to ask an admin when an organization server without sign-in needs one", async () => {
    const row = cloudRows([{ id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "organization", repository: null, revision: 1, config: FLORA,
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: false, updatedAt: checkedAt, lastCheck: { status: "needs-auth", checkedAt } }], { editable: true })[0]!;
    await render(row);
    const status = section("Status")!;
    expect(status.textContent).toContain("Ask an admin of Acme to turn on sign-in.");
    expect(button("Sign in")).toBeUndefined();
  });

  it("greys Sign in while the page is offline", async () => {
    await render(needsSignIn.Myself(), { locked: "Offline · using saved settings" });
    expect(button("Sign in")!.disabled).toBe(true);
  });

  // ── Sign-in edge cases (Cust-MCP-Signin-2 #1, #2; Cust-MCP-Signin #3) ──

  const signInRow = (reason: "expired" | "client" | "redirect", owner: "user" | "organization" = "user", extra: Partial<CloudMcpExtension> = {}) => cloudRows([{
    id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner, repository: null, revision: 1,
    config: { name: reason === "redirect" ? "linear-dev" : "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth" },
    secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: owner === "user", updatedAt: "2026-01-01T00:00:00Z",
    oauth: { status: "needs-auth", reason }, ...extra,
  }], { editable: true })[0]!;

  it("keeps Used in settable before it connects: a client identity or a refused sign-in shows Repositories (Signin-2 #1-#2)", async () => {
    const repositories = { data: [{ value: "acme/app", label: "acme/app" }, { value: "acme/old", label: "acme/old" }], error: null };
    await render(signInRow("client", "user", { usedIn: { excluded: ["acme/old"] } }), { callbackUrl: "https://api.zeros.build/mcp/oauth/callback", repositories });
    expect(section("Advanced client identity")).toBeDefined();
    expect(section("Repositories")).toBeDefined();
    expect(section("Tools")).toBeUndefined();
  });

  it("asks for a client identity in place, with the callback URL to copy, then signs in once it's saved (D33)", async () => {
    const row = signInRow("client");
    await render(row, { callbackUrl: "https://api.zeros.build/mcp/oauth/callback" });
    // One warning in place of the status, then the fields and Metadata only (Cust-MCP-Signin-2 #1).
    expect(section("Status")).toBeUndefined();
    expect(host.querySelector("[data-mcp-client-identity]")!.textContent).toBe("notion needs an OAuth app you create on its site. Add its client ID to sign in.");
    const fix = section("Advanced client identity")!;
    expect(fix.textContent).toContain("Saved on Zeros, encrypted");
    expect(fix.textContent).toContain("Paste this into the OAuth app");
    expect(fix.querySelector("[data-mcp-callback-url]")!.getAttribute("title")).toBe("https://api.zeros.build/mcp/oauth/callback");
    expect(fix.querySelector("[data-mcp-callback-url]")!.textContent).toBe("api.zeros.build/mcp/oauth/callback");
    expect(fix.querySelector<HTMLInputElement>("input[aria-label='Scopes']")!.placeholder).toBe("read write");
    for (const title of ["Use", "Account", "Tools"]) expect(section(title)).toBeUndefined();
    expect(section("Metadata")).toBeDefined();
    const signIn = [...fix.querySelectorAll("button")].find((node) => node.textContent === "Sign in")!;
    // Sign in is offered at once (Cust-MCP-Signin-2 #1); without a client ID it says what is missing and saves nothing.
    expect(signIn.disabled).toBe(false);
    await act(async () => signIn.click());
    expect(fix.querySelector('[role="alert"]')!.textContent).toBe("Add the client ID from the OAuth app.");
    expect(fix.querySelector<HTMLInputElement>("input[aria-label='Client ID']")!.getAttribute("aria-invalid")).toBe("true");
    expect(actions.onSaveConnection).not.toHaveBeenCalled();
    await type(fix.querySelector<HTMLInputElement>("input[aria-label='Client ID']")!, " client-1 ");
    await type(fix.querySelector<HTMLInputElement>("input[aria-label='Client secret']")!, "shh");
    await type(fix.querySelector<HTMLInputElement>("input[aria-label='Scopes']")!, "read write");
    await act(async () => signIn.click());
    const draft = actions.onSaveConnection.mock.calls[0]![0] as Draft;
    expect(draft).toMatchObject({ oauthMode: "custom", oauthClientId: "client-1", oauthClientSecret: "shh", oauthScopes: "read write" });
    expect(actions.onSignIn).not.toHaveBeenCalled();
    // The saved server comes back with its client: sign in with it.
    await render(signInRow("client", "user", { revision: 2, oauth: { status: "needs-auth" },
      config: { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth", oauth_client_mode: "custom", oauth_client_id: "client-1" } }),
    { callbackUrl: "https://api.zeros.build/mcp/oauth/callback" });
    expect(actions.onSignIn).toHaveBeenCalledOnce();
  });

  it("gives a This computer server the loopback callback, stored on this computer", async () => {
    const row = localRows({ servers: [{ name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth" }],
      gateway: { running: true, error: null, servers: [{ name: "notion", url: "https://notion.example/mcp", state: "needs-auth", toolCount: 0, reason: "client" }] },
      view: "local", storage: "local", canEdit: true })[0]!;
    await render(row, { callbackUrl: "http://127.0.0.1:4100/callback" });
    const fix = section("Advanced client identity")!;
    expect(fix.querySelector("[data-mcp-callback-url]")!.getAttribute("title")).toBe("http://127.0.0.1:4100/callback");
    expect(fix.textContent).toContain("Saved on this computer, encrypted");
  });

  it("tells a member to ask an admin for the client identity, with no fields", async () => {
    await render(signInRow("client", "organization"));
    expect(host.querySelector("[data-mcp-client-identity]")!.textContent).toBe("notion needs an OAuth app. Ask an admin of Acme to add its client ID.");
    expect(section("Advanced client identity")).toBeUndefined();
    expect(host.querySelector("input")).toBeNull();
  });

  it("shows the callback URL in Edit when the server uses its own client", async () => {
    await render(localRow({ name: "crm", transport: "http", url: "https://crm.example/mcp", auth: "oauth", oauth_client_mode: "custom", oauth_client_id: "client" }),
      { callbackUrl: "http://127.0.0.1:4100/callback" });
    await menu("Edit");
    expect(host.textContent).toContain("Callback URL");
    expect([...host.querySelectorAll<HTMLInputElement>("input[readonly]")].map((input) => input.value)).toContain("http://127.0.0.1:4100/callback");
  });

  it("offers Keep on this computer for a Myself server that only allows sign-in here (D34)", async () => {
    await render(signInRow("redirect"), { placement: { checked: false, lock: null } });
    // One warning with its buttons, then Metadata (Cust-MCP-Signin-2 #2).
    expect(section("Status")).toBeUndefined();
    const notice = host.querySelector<HTMLElement>("[data-mcp-cloud-sign-in]")!;
    expect(notice.textContent).toContain("linear-dev only allows sign-in on this computer, so cloud chats can’t use it.");
    for (const title of ["Use", "Account", "Repositories", "Tools"]) expect(section(title)).toBeUndefined();
    await act(async () => [...notice.querySelectorAll("button")].find((node) => node.textContent === "Keep on this computer")!.click());
    expect(actions.onMove).toHaveBeenCalledExactlyOnceWith(true, undefined);
    await act(async () => [...notice.querySelectorAll("button")].find((node) => node.textContent === "Cancel")!.click());
    expect(host.querySelector("[data-mcp-cloud-sign-in]")).toBeNull();
    // Dismissed, the drawer's own cards come back.
    expect(section("Use")).toBeDefined();
  });

  it("asks for stored keys before keeping it here, through the move confirm (D34, D76)", async () => {
    const row = signInRow("redirect", "user", { secrets: { env: [], headers: [], oauthClientSecret: true },
      config: { name: "linear-dev", transport: "http", url: "https://notion.example/mcp", auth: "oauth", oauth_client_mode: "custom", oauth_client_id: "c" } });
    await render(row, { placement: { checked: false, lock: null } });
    await act(async () => [...host.querySelector("[data-mcp-cloud-sign-in]")!.querySelectorAll("button")].find((node) => node.textContent === "Keep on this computer")!.click());
    expect(actions.onMove).not.toHaveBeenCalled();
    expect(section("Use")!.querySelector('[role="group"]')!.getAttribute("aria-label")).toBe("Keep on this computer only?");
  });

  it("says an organization server only allows sign-in on this computer, with nothing to move", async () => {
    await render(signInRow("redirect", "organization"));
    const notice = host.querySelector<HTMLElement>("[data-mcp-cloud-sign-in]")!;
    expect(notice.textContent).toContain("linear-dev only allows sign-in on this computer, so cloud chats can’t use it.");
    expect([...notice.querySelectorAll("button")].map((node) => node.textContent)).not.toContain("Keep on this computer");
  });

  it("says a sign-in expired and offers Sign in again", async () => {
    await render(signInRow("expired"));
    expect(section("Status")!.textContent).toContain("Sign-in expired");
    expect(section("Account")!.textContent).toContain("Sign-in expired");
    await act(async () => button("Sign in again")!.click());
    expect(actions.onSignIn).toHaveBeenCalledOnce();
  });
});

describe("Used in for a This computer server (D45, D85)", () => {
  const boxes = () => [...usedInList()!.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  const choices: UsedInChoice[] = [
    { repository: "/Users/me/app", label: "app", used: true },
    { repository: "/Users/me/web", label: "web", used: false },
  ];

  it("lists the repositories on this Mac and turns one off or on by its folder", async () => {
    await render(localRow({ name: "postgres", command: "pg" }), { localUsedIn: choices });
    expect(section("Repositories")!.textContent).toContain("Turn it off for single repositories");
    expect(section("Repositories")!.querySelector("button[aria-label^='Used in']")!.getAttribute("aria-label")).toBe("Used in: All but web");
    await openUsedIn();
    expect(usedInList()!.querySelector("[data-mcp-used-in-title]")!.textContent).toBe("Use postgres in");
    expect(boxes().map((box) => [box.checked, box.disabled])).toEqual([[true, false], [false, false]]);
    await act(async () => boxes()[1]!.click());
    expect(actions.onUsedIn).toHaveBeenCalledExactlyOnceWith("/Users/me/web", true);
  });

  it("has none while This computer servers still come from settings files, or for a server of one repository", async () => {
    await render(localRow({ name: "postgres", command: "pg" }));
    expect(section("Repositories")).toBeUndefined();
    const repoRow = localRows({
      servers: [{ name: "docs", command: "docs" }], gateway: { running: true, error: null, servers: [] }, view: "repo:p1", storage: "repo-local", repoRoot: "/Users/me/app", canEdit: true,
    })[0]!;
    await render(repoRow, { localUsedIn: choices });
    expect(section("Repositories")).toBeUndefined();
  });

  it("offers New repositories for this Mac once the engine keeps it, sending the folders shown as used", async () => {
    const newBox = () => usedInList()!.querySelector<HTMLInputElement>("[data-mcp-used-in-new] input[type=checkbox]");
    await render(localRow({ name: "postgres", command: "pg" }), { localUsedIn: choices });
    await openUsedIn();
    expect(newBox()).toBeNull();
    await render(localRow({ name: "postgres", command: "pg" }), { localUsedIn: choices, localNewRepositories: true });
    expect(newBox()!.checked).toBe(true);
    await act(async () => newBox()!.click());
    expect(actions.onUsedInNew).toHaveBeenCalledExactlyOnceWith(false, ["/Users/me/app"]);
    await render(localRow({ name: "postgres", command: "pg" }), { localUsedIn: choices, localNewRepositories: false });
    expect(section("Repositories")!.textContent).toContain("Only these repositories");
    expect(section("Repositories")!.querySelector("button[aria-label^='Used in']")!.getAttribute("aria-label")).toBe("Used in: app");
    expect(newBox()!.checked).toBe(false);
  });

  it("says when there are no repositories on this Mac yet", async () => {
    await render(localRow({ name: "postgres", command: "pg" }), { localUsedIn: [] });
    expect(section("Repositories")!.textContent).toContain("All repositories");
    await openUsedIn();
    expect(usedInList()!.textContent).toContain("No repositories yet.");
  });
});
