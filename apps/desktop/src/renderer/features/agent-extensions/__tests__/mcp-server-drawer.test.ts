// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SideDrawer } from "../../../shared/ui/primitives/side-drawer";
import { McpServerDrawerContent, type McpServerDrawerActions } from "../customize/mcp-server-drawer";
import { cloudRows, localRows, type McpRow } from "../customize/mcp-view-sources";
import type { Draft } from "../mcp-server-model";

let host: HTMLDivElement;
let root: Root;
let actions: { [K in keyof McpServerDrawerActions]-?: ReturnType<typeof vi.fn> };

const render = (row: McpRow, extra: { tools?: string[]; locked?: string | null } = {}) => act(async () => root.render(
  createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
    createElement(McpServerDrawerContent, {
      row, organizationName: "Acme", busy: false, signingIn: false, signInWaiting: false,
      tools: extra.tools, locked: extra.locked ?? null, actions: actions as unknown as McpServerDrawerActions,
    })),
));
const button = (name: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
const section = (title: string) => [...host.querySelectorAll("section")].find((node) => node.querySelector("h3")?.textContent === title);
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
    onSignInWithoutBrowser: vi.fn(), onCancelSignIn: vi.fn(), onRetry: vi.fn(), onSignOut: vi.fn(), onAddToMine: vi.fn(),
  };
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
  it("edits the connection and saves only on Save, with Discard restoring it", async () => {
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp" }));
    const url = section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!;
    expect(url.value).toBe("https://docs.example/mcp");
    expect(button("Save changes")).toBeUndefined();
    await type(url, "https://docs.example/v2");
    await act(async () => button("Discard")!.click());
    expect(section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!.value).toBe("https://docs.example/mcp");
    await type(section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://docs.example/v2");
    await act(async () => button("Save changes")!.click());
    expect(actions.onSaveConnection).toHaveBeenCalledTimes(1);
    const draft = actions.onSaveConnection.mock.calls[0]![0] as Draft;
    expect(draft).toMatchObject({ name: "docs", transport: "http", url: "https://docs.example/v2" });
  });

  it("checks the draft before saving", async () => {
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp" }));
    await type(section("Connection")!.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "not a url");
    await act(async () => button("Save changes")!.click());
    expect(actions.onSaveConnection).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("valid HTTP or HTTPS");
  });

  it("switches Use, sets tools Off or Allow, and removes", async () => {
    await render(localRow({ name: "docs", transport: "http", url: "https://docs.example/mcp", disabled_tools: ["write"] }), { tools: ["read", "write"] });
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(actions.onToggle).toHaveBeenCalledWith(false);
    const groups = [...host.querySelectorAll('[role="radiogroup"]')].filter((node) => node.getAttribute("aria-label") !== "Server type");
    expect(groups.map((group) => group.querySelector('[aria-checked="true"]')!.textContent)).toEqual(["Allow", "Off"]);
    // Ask is not offered yet.
    expect(groups[0]!.textContent).toBe("OffAllow");
    await act(async () => groups[0]!.querySelector<HTMLButtonElement>('[role="radio"]')!.click());
    expect(actions.onToolChange).toHaveBeenCalledWith("read", false);
    await act(async () => button("Remove")!.click());
    expect(actions.onRemove).toHaveBeenCalled();
    expect(host.querySelector("dl")!.textContent).toContain("This computer");
  });

  it("is read-only for a member viewing an organization server", async () => {
    const row = cloudRows([{
      id: "11111111-1111-4111-8111-111111111111", kind: "mcp", owner: "organization", repository: null, revision: 1,
      config: { name: "shared", transport: "http", url: "https://shared.example/mcp", auth: "oauth" },
      secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: false, updatedAt: "2026-01-01T00:00:00Z", oauth: { status: "needs-auth" },
    }], { editable: true })[0]!;
    await render(row, { tools: ["read"] });
    expect(section("Connection")).toBeUndefined();
    expect(button("Remove")).toBeUndefined();
    expect(host.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[role="radio"]')!.disabled).toBe(true);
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
    expect(section("Connection")).toBeUndefined();
    expect(host.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
  });

  it("offers Add to mine for a server found in another tool", async () => {
    const row: McpRow = { ...localRow({ name: "linear", transport: "http", url: "https://linear.example/mcp" }), storage: "found", canEdit: false, source: "Found in Cursor" };
    await render(row);
    expect(section("Use")).toBeUndefined();
    await act(async () => button("Add to mine")!.click());
    expect(actions.onAddToMine).toHaveBeenCalled();
  });
});
