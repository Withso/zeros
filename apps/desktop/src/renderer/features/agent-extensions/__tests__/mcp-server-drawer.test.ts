// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SideDrawer } from "../../../shared/ui/primitives/side-drawer";
import { McpServerDrawerContent, type McpDrawerRepositories, type McpServerDrawerActions } from "../customize/mcp-server-drawer";
import type { LocalMcpAccounts } from "../customize/mcp-local-accounts";
import type { CloudMcpExtension } from "../mcp-cloud-api";
import { cloudRows, localRows, type McpRow } from "../customize/mcp-view-sources";
import type { ThisComputerOnly } from "../customize/mcp-drawer-model";
import type { Draft } from "../mcp-server-model";
import type { McpAccountsActions } from "../customize/mcp-accounts-section";

let host: HTMLDivElement;
let root: Root;
let actions: { [K in Exclude<keyof McpServerDrawerActions, "accounts">]-?: ReturnType<typeof vi.fn> };
let accountActions: { [K in keyof McpAccountsActions]-?: ReturnType<typeof vi.fn> };

const render = (row: McpRow, extra: {
  tools?: string[]; locked?: string | null; checking?: boolean; placement?: ThisComputerOnly | null; without?: (keyof McpServerDrawerActions)[];
  repository?: string | null; repositories?: McpDrawerRepositories;
  signingIn?: boolean; noBrowser?: { url: string; busy: boolean; onComplete: (code: string) => void } | null;
  toolsUpdatedAt?: number; removed?: boolean; accounts?: boolean; localAccounts?: LocalMcpAccounts | null;
} = {}) => act(async () => root.render(
  createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
    createElement(McpServerDrawerContent, {
      row, organizationName: "Acme", busy: false, signingIn: extra.signingIn ?? false, signInWaiting: false, checking: extra.checking ?? false,
      noBrowser: extra.noBrowser ?? null,
      tools: extra.tools, locked: extra.locked ?? null, placement: extra.placement ?? null,
      repository: extra.repository ?? null, repositories: extra.repositories,
      toolsUpdatedAt: extra.toolsUpdatedAt, removed: extra.removed, localAccounts: extra.localAccounts ?? null,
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
    onToggle: vi.fn(), onToolChange: vi.fn(), onSaveConnection: vi.fn(async () => true), onRemove: vi.fn(), onSignIn: vi.fn(),
    onSignInWithoutBrowser: vi.fn(), onCancelSignIn: vi.fn(), onRetry: vi.fn(), onCheck: vi.fn(), onRefreshTools: vi.fn(), onSignOut: vi.fn(), onAddToMine: vi.fn(),
    onMove: vi.fn(async () => true), onUse: vi.fn(), onRequired: vi.fn(), onUsedIn: vi.fn(), onRepositoryAccount: vi.fn(),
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
    expect(button("Save")!.disabled).toBe(true);
    await type(url, "https://docs.example/v2");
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

  it("checks the draft before saving", async () => {
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp" }));
    await menu("Edit");
    await type(section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "not a url");
    await act(async () => button("Save")!.click());
    expect(actions.onSaveConnection).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("valid HTTP or HTTPS");
  });

  it("switches Use, sets tools Off or Allow, and removes", async () => {
    // The gateway enforces tool access for servers it fronts (API key, sign-in).
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "header", disabled_tools: ["write"] }), { tools: ["read", "write"] });
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(actions.onToggle).toHaveBeenCalledWith(false);
    const groups = [...host.querySelectorAll('[role="radiogroup"]')].filter((node) => node.getAttribute("aria-label") !== "Server type");
    expect(groups.map((group) => group.querySelector('[aria-checked="true"]')!.textContent)).toEqual(["Allow", "Off"]);
    // Ask is not offered yet.
    expect(groups[0]!.textContent).toBe("OffAllow");
    await act(async () => groups[0]!.querySelector<HTMLButtonElement>('[role="radio"]')!.click());
    expect(actions.onToolChange).toHaveBeenCalledWith("read", false);
    await menu("Remove");
    expect(actions.onRemove).toHaveBeenCalled();
    expect(host.querySelector("dl")!.textContent).toContain("This computer");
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
    expect(section("Tools")!.textContent).toContain("Tools appear after it connects.");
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
    const row = localRow({ name: "files", transport: "stdio", command: "npx", args: ["files-mcp"] });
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

  it("opens on 6 tools, pages 50 more at a time, and search starts over (Cust-MCP-States #1)", async () => {
    const tools = Array.from({ length: 120 }, (_, index) => `tool_${String(index).padStart(3, "0")}`);
    await render(localRow({ name: "big", transport: "http", url: "https://big.example/mcp" }), { tools });
    const listed = () => section("Tools")!.querySelectorAll("li").length;
    expect(listed()).toBe(6);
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

  it("says when tools appear for a server with none yet", async () => {
    await render(localRow({ name: "fresh", transport: "http", url: "https://fresh.example/mcp" }));
    expect(section("Tools")!.textContent).toBe("ToolsTools appear after it connects.");
  });

  it("signs in without a browser inside the drawer (Cust-MCP-Signin #2)", async () => {
    const onComplete = vi.fn();
    await render(localRow({ name: "figma", transport: "http", url: "https://figma.example/mcp", auth: "oauth" }),
      { signingIn: true, noBrowser: { url: "https://figma.example/authorize?x=1", busy: false, onComplete } });
    const panel = host.querySelector<HTMLElement>("[data-mcp-no-browser]")!;
    expect(panel.textContent).toContain("Sign in to figma");
    expect(panel.querySelector<HTMLInputElement>("input[readonly]")!.value).toBe("https://figma.example/authorize?x=1");
    expect(section("Status")!.textContent).toContain("Waiting for the code…");
    expect(button("Finish sign-in")!.disabled).toBe(true);
    await type(panel.querySelector<HTMLInputElement>("input[type=password]")!, " code=abc ");
    await act(async () => button("Finish sign-in")!.click());
    expect(onComplete).toHaveBeenCalledExactlyOnceWith("code=abc");
    await act(async () => button("Cancel")!.click());
    expect(actions.onCancelSignIn).toHaveBeenCalled();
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
    expect(confirm.textContent).toContain("Enter its keys and values again; Zeros never sends them back.");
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

  it("keeps a command server whose command is a file on this Mac here, ticked, with the reason (D77)", async () => {
    await render(localRow({ name: "fs", transport: "stdio", command: "/usr/local/bin/fs-mcp" }), { placement: { checked: true, lock: "Its command is a file on this Mac." } });
    const box = section("Use")!.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(true);
    expect(section("Use")!.textContent).toContain("Its command is a file on this Mac.");
    await act(async () => box.click());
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
      expect(section("Tools")!.textContent).toContain("Admins set the most it can do. You can make it stricter.");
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

    it("shows a member's Use as On while admins require it (D81)", async () => {
      await render(shared({ required: true }), { repositories });
      // A fixed On with a lock, not a switch that never moves (Cust-MCP-Roles #2).
      expect(switches()).toHaveLength(0);
      expect(section("Use")!.querySelector("[data-mcp-required]")!.textContent).toBe("On");
      expect(section("Use")!.textContent).toContain("Required by Acme admins");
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
        expect(list.querySelector("h3")!.textContent).toBe("Your accounts2");
        expect([...list.querySelectorAll("[data-mcp-account]")].map((node) => node.getAttribute("data-mcp-account"))).toEqual([acme.id, personal.id]);
        expect(accountRow(acme.id).textContent).toContain("Acme");
        expect(accountRow(acme.id).textContent).toContain("ada@acme.example");
        expect(accountRow(acme.id).querySelector("[data-mcp-account-default]")!.textContent).toBe("Default");
        expect(accountRow(personal.id).textContent).toContain("ada@example.test · used in app");
        expect(accountRow(personal.id).querySelector("[data-mcp-account-default]")).toBeNull();
        // The single sign-in row gives way to the list.
        expect(list.textContent).not.toContain("Signed in");
        await act(async () => button("Add account")!.click());
        expect(accountActions.onAdd).toHaveBeenCalledOnce();
      });

      it("offers Sign in again, Make default, Use for repositories…, Rename and Remove, and the Default no Make default", async () => {
        await render(two(), { repositories, accounts: true });
        expect(await accountMenu(personal.id)).toEqual(["Sign in again", "Make default", "Use for repositories…", "Rename", "Remove"]);
        expect(await accountMenu(acme.id)).toEqual(["Sign in again", "Rename", "Remove"]);
        await accountMenu(personal.id, "Make default");
        expect(accountActions.onMakeDefault).toHaveBeenCalledExactlyOnceWith(personal.id);
        await accountMenu(personal.id, "Sign in again");
        expect(accountActions.onSignIn).toHaveBeenCalledExactlyOnceWith(personal.id);
        await accountMenu(personal.id, "Remove");
        expect(accountActions.onRemove).toHaveBeenCalledExactlyOnceWith(personal.id);
        expect(host.querySelector("[data-mcp-only-account]")).toBeNull();
      });

      it("picks the repositories an account is used in, naming the account that holds one now", async () => {
        await render(two(), { repositories, accounts: true });
        await accountMenu(personal.id, "Use for repositories…");
        const group = host.querySelector<HTMLElement>("[data-mcp-account-repositories]")!;
        const boxes = [...group.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
        expect(boxes.map((box) => box.checked)).toEqual([true, false]);
        expect(group.textContent).toContain("Ticking one moves it from another account.");
        await act(async () => boxes[1]!.click());
        expect(accountActions.onRepository).toHaveBeenCalledExactlyOnceWith(personal.id, "acme/old", true);
        await act(async () => boxes[0]!.click());
        expect(accountActions.onRepository).toHaveBeenLastCalledWith(personal.id, "acme/app", false);
        await act(async () => button("Done")!.click());
        expect(host.querySelector("[data-mcp-account-repositories]")).toBeNull();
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
        expect(accountRow(acme.id).textContent).toContain("ada@acme.example · Not signed in");
        expect(await accountMenu(acme.id)).toEqual(["Sign in", "Rename", "Remove"]);
        await accountMenu(acme.id, "Remove");
        expect(accountActions.onRemove).not.toHaveBeenCalled();
        const confirm = host.querySelector<HTMLElement>("[data-mcp-only-account]")!;
        expect(confirm.textContent).toContain("This is notion’s only account. Agents lose its tools until you sign in again.");
        await act(async () => button("Cancel")!.click());
        expect(host.querySelector("[data-mcp-only-account]")).toBeNull();
        await accountMenu(acme.id, "Remove");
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
        expect(await accountMenu(personal.id)).toEqual(["Sign in", "Make default", "Use for repositories…", "Rename", "Remove"]);
        await accountMenu(personal.id, "Use for repositories…");
        const boxes = [...host.querySelectorAll<HTMLInputElement>("[data-mcp-account-repositories] input[type=checkbox]")];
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
});
