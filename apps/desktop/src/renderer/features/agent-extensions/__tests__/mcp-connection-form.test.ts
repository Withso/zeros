// @vitest-environment jsdom
// The connection fields: editing a saved server keeps its type (Cust-MCP-Edit-flows #1).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectionDraftFrom, McpConnectionForm } from "../customize/mcp-connection-form";
import { secureDraftFromServer } from "../mcp-server-model";
import type { ConnectionDraft } from "../customize/mcp-connection-form";
import { pngLogo } from "./mcp-custom-logo-fixture";

const files = vi.hoisted(() => ({ result: "" as string | Error }));
vi.mock("../customize/mcp-logo-file", async (original) => ({
  ...await original<object>(),
  mcpLogoFromFile: async () => { if (files.result instanceof Error) throw files.result; return files.result; },
}));
const toasts = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({ ...await original<object>(), toast: { ...toasts, success: vi.fn() } }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const value = connectionDraftFrom({ ...secureDraftFromServer({ name: "docs", type: "http", url: "https://docs.example/mcp" }), transport: "http" });

describe("the connection form", () => {
  it("offers Type for a new server", async () => {
    await act(async () => root.render(createElement(McpConnectionForm, { value, onChange: () => {} })));
    expect(host.querySelector("[aria-label='Server type']")).not.toBeNull();
  });

  it("keeps an existing server's type, without a Type control", async () => {
    await act(async () => root.render(createElement(McpConnectionForm, { value, onChange: () => {}, legacyTransport: "http" })));
    expect(host.querySelector("[aria-label='Server type']")).toBeNull();
    expect(host.textContent).not.toContain("Type");
    expect(host.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!.value).toBe("https://docs.example/mcp");
  });

  const command = (line: string, env: Record<string, string> = {}) =>
    connectionDraftFrom(secureDraftFromServer({ name: "postgres", transport: "stdio", command: line.split(" ")[0], args: line.split(" ").slice(1), env }));
  const nameField = () => host.querySelector<HTMLInputElement>("input[placeholder='e.g. context7']")!;

  it("shows the logo in Name and says where it comes from (Cust-MCP-Add-flows #2, States #3, Edit-flows #1)", async () => {
    const acme = connectionDraftFrom({ ...secureDraftFromServer({ name: "acme-tools", transport: "http", url: "https://mcp.acme.dev/mcp" }), transport: "http" });
    await act(async () => root.render(createElement(McpConnectionForm, { value: acme, onChange: () => {} })));
    expect(nameField().closest("[data-slot='input-group']")!.querySelector("[data-mcp-letter-tile], img")).not.toBeNull();
    expect(host.textContent).toContain("Logo from mcp.acme.dev.");
    await act(async () => root.render(createElement(McpConnectionForm, { value: connectionDraftFrom({ ...secureDraftFromServer({ name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" }), transport: "http" }), onChange: () => {}, legacyTransport: "http" })));
    // Editing a saved server shows no source line (Cust-MCP-Edit-flows #1).
    expect(host.textContent).not.toContain("Logo from linear.app.");
    await act(async () => root.render(createElement(McpConnectionForm, { value: command("uvx mcp-postgres --readonly"), onChange: () => {} })));
    expect(host.textContent).toContain("Logo found from the package.");
    // Nothing to find a logo from: no line.
    await act(async () => root.render(createElement(McpConnectionForm, { value: command("./bin/db"), onChange: () => {} })));
    expect(host.textContent).not.toContain("Logo");
    await act(async () => root.render(createElement(McpConnectionForm, { value: connectionDraftFrom({ ...secureDraftFromServer({ name: "dev", transport: "http", url: "http://localhost:3000/mcp" }), transport: "http" }), onChange: () => {} })));
    expect(host.textContent).not.toContain("Logo");
  });

  it("says values stay in this computer's Keychain only where they do (Cust-MCP-States #3)", async () => {
    await act(async () => root.render(createElement(McpConnectionForm, { value: command("uvx mcp-postgres", { DATABASE_URL: "postgres://x" }), onChange: () => {}, secretsHere: true })));
    expect(host.textContent).toContain("Values stay in this computer’s Keychain.");
    expect(host.textContent).not.toContain("Stored securely.");
    await act(async () => root.render(createElement(McpConnectionForm, { value: command("uvx mcp-postgres", { DATABASE_URL: "postgres://x" }), onChange: () => {} })));
    expect(host.textContent).toContain("Stored securely.");
    expect(host.textContent).not.toContain("Keychain");
  });

  const acme = () => connectionDraftFrom({ ...secureDraftFromServer({ name: "acme-tools", transport: "http", url: "https://mcp.acme.dev/mcp" }), transport: "http" });
  const button = (text: string) => [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
  const pickFile = async () => {
    const input = host.querySelector<HTMLInputElement>("input[type='file']")!;
    expect(input.accept).toBe("image/png,image/jpeg,image/webp,image/gif");
    Object.defineProperty(input, "files", { value: [new File(["x"], "logo.png", { type: "image/png" })], configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
  };

  it("says You can change it. under the logo line, and a picked logo replaces the found one (Cust-MCP-Add-flows #2)", async () => {
    const onChange = vi.fn<(next: ConnectionDraft) => void>();
    await act(async () => root.render(createElement(McpConnectionForm, { value: acme(), onChange })));
    expect(host.textContent).toContain("Logo from mcp.acme.dev. You can change it.");
    files.result = pngLogo();
    await pickFile();
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ logo: pngLogo() }));
    await act(async () => root.render(createElement(McpConnectionForm, { value: { ...acme(), logo: pngLogo() }, onChange })));
    expect(host.querySelector("[data-slot='input-group'] img")?.getAttribute("src")).toBe(pngLogo());
    expect(host.textContent).toContain("Your own logo.");
    expect(host.textContent).not.toContain("Logo from");
    await act(async () => button("Reset")!.click());
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ logo: null }));
  });

  it("keeps the logo through other edits of the form", async () => {
    const onChange = vi.fn<(next: ConnectionDraft) => void>();
    await act(async () => root.render(createElement(McpConnectionForm, { value: { ...acme(), logo: pngLogo() }, onChange })));
    const url = host.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(url, "https://mcp.acme.dev/v2");
      url.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ logo: pngLogo() }));
  });

  it("says why a picked file can't be a logo, and changes nothing", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(createElement(McpConnectionForm, { value: acme(), onChange })));
    files.result = new Error("SVG logos aren’t supported. Use a PNG, JPEG, WebP or GIF image.");
    await pickFile();
    expect(toasts.error).toHaveBeenCalledWith("SVG logos aren’t supported. Use a PNG, JPEG, WebP or GIF image.");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("offers the change when editing, with the saved logo, and none where the logo can't change", async () => {
    await act(async () => root.render(createElement(McpConnectionForm, { value: acme(), onChange: () => {}, legacyTransport: "http", savedLogo: pngLogo() })));
    expect(host.textContent).toContain("Your own logo.");
    expect(host.querySelector("[data-slot='input-group'] img")?.getAttribute("src")).toBe(pngLogo());
    await act(async () => root.render(createElement(McpConnectionForm, { value: { ...acme(), logo: null }, onChange: () => {}, legacyTransport: "http", savedLogo: pngLogo() })));
    expect(button("Change logo")).toBeDefined();
    await act(async () => root.render(createElement(McpConnectionForm, { value: acme(), onChange: () => {}, logoChangeable: false })));
    expect(host.textContent).toContain("Logo from mcp.acme.dev.");
    expect(host.textContent).not.toContain("You can change it.");
    expect(host.querySelector("input[type='file']")).toBeNull();
  });
});
