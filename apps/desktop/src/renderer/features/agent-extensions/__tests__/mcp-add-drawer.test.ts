// @vitest-environment jsdom
// The Add drawer's two steps (Cust-MCP-Add, Cust-MCP-Add-flows): a paste box
// and Custom server, then the server's form with Back.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SideDrawer } from "../../../shared/ui/primitives/side-drawer";
import { McpAddDrawerContent } from "../customize/mcp-add-drawer";
import type { Draft } from "../mcp-server-model";

let host: HTMLDivElement;
let root: Root;
const onAdd = vi.fn(async (_draft: Draft) => true);
const onImport = vi.fn();
const onCancel = vi.fn();

const render = (canImport = false) => act(async () => root.render(
  createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
    createElement(McpAddDrawerContent, {
      targetLabel: "Myself", targetHint: "runs on this computer and in your cloud chats.", takenNames: new Set<string>(),
      canImport, onImport, findDuplicate: () => null, onAdd, onCancel,
    })),
));
const button = (name: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim().startsWith(name));
const title = () => host.querySelector("h2")!.textContent;
const paste = () => host.querySelector<HTMLInputElement>("input[aria-label='Paste a URL or a config']");
const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onAdd.mockClear(); onImport.mockClear(); onCancel.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the Add drawer", () => {
  it("starts with the paste box, Custom server and where it adds, and no form", async () => {
    await render();
    expect(title()).toBe("Add MCP server");
    expect(paste()).not.toBeNull();
    expect(button("Custom server")!.textContent).toContain("A URL or a command");
    expect(button("Import from other tools")).toBeUndefined();
    expect(host.textContent).toContain("Adds to Myself: runs on this computer and in your cloud chats.");
    expect(button("Add server")).toBeUndefined();
  });

  it("offers Import only where it applies (D28)", async () => {
    await render(true);
    await act(async () => button("Import from other tools")!.click());
    expect(onImport).toHaveBeenCalledOnce();
  });

  it("offers a pasted URL as a custom server, fills the form, and Back returns to the paste box", async () => {
    await render();
    await type(paste()!, "https://docs.example/mcp");
    await act(async () => paste()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    // An unknown address: no Found row, only "Add as a custom server" (Cust-MCP-Add-flows #1).
    expect(title()).toBe("Add MCP server");
    expect(host.querySelector("[aria-label='Found']")).toBeNull();
    expect(host.textContent).toContain("Pasting JSON or TOML from another tool lists every server it holds, ready to import.");
    await act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent?.startsWith("Add as a custom server"))!.click());
    expect(title()).toBe("Custom server");
    expect(host.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!.value).toBe("https://docs.example/mcp");
    // Sign in is the default, so the button says what happens next.
    await act(async () => button("Add and sign in")!.click());
    expect(onAdd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ transport: "http", url: "https://docs.example/mcp" }));
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-label='Back']")!.click());
    expect(title()).toBe("Add MCP server");
  });

  it("finds a known product from its address and names it after the product", async () => {
    await render();
    await type(paste()!, "https://mcp.linear.app/mcp");
    await act(async () => paste()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const found = host.querySelector<HTMLElement>("[aria-label='Found']")!;
    expect(found.textContent).toContain("Linear");
    expect(found.textContent).toContain("mcp.linear.app · known server");
    await act(async () => [...found.querySelectorAll("button")].find((node) => node.textContent === "Add")!.click());
    expect(title()).toBe("Custom server");
    await act(async () => button("Add and sign in")!.click());
    expect(onAdd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "linear", auth: "oauth", url: "https://mcp.linear.app/mcp" }));
  });

  it("says when pasted text holds nothing to add, and stays on the first step", async () => {
    await render();
    await type(paste()!, "{ \"mcpServers\": ");
    await act(async () => paste()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(title()).toBe("Add MCP server");
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("opens an empty form from Custom server", async () => {
    await render();
    await act(async () => button("Custom server")!.click());
    expect(title()).toBe("Custom server");
    expect(host.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!.value).toBe("");
    await act(async () => button("Cancel")!.click());
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
