// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { McpChatLogo } from "../mcp-chat-logo";
import { mcpCustomLogos } from "../../agent-extensions/customize/mcp-custom-logos";
import { pngLogo } from "../../agent-extensions/__tests__/mcp-custom-logo-fixture";

let host: HTMLDivElement;
let root: Root;
const chosen = pngLogo(), other = pngLogo(32, 32);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  mcpCustomLogos.remember("local", []);
  mcpCustomLogos.remember("org:a", []);
  vi.unstubAllGlobals();
});
const src = () => host.querySelector("img")?.getAttribute("src") ?? null;

describe("a chosen logo in the chat (Tools list, Ask card)", () => {
  it("shows the logo Customize remembered for the server's name, and follows a change", async () => {
    mcpCustomLogos.remember("local", [{ name: "Acme tools", logo: chosen }]);
    await act(async () => root.render(createElement(McpChatLogo, { name: "acme tools" })));
    expect(src()).toBe(chosen);
    await act(async () => mcpCustomLogos.remember("local", []));
    expect(src()).toBeNull();
    expect(host.querySelector("[data-mcp-letter-tile]")?.textContent).toBe("A");
  });

  it("prefers the row's own logo, and reads only the chat's organization when given", async () => {
    mcpCustomLogos.remember("local", [{ name: "acme", logo: chosen }]);
    mcpCustomLogos.remember("org:a", [{ name: "acme", logo: other }]);
    await act(async () => root.render(createElement(McpChatLogo, { name: "acme", places: ["org:a"] })));
    expect(src()).toBe(other);
    await act(async () => root.render(createElement(McpChatLogo, { name: "acme", places: ["org:a"], custom: chosen })));
    expect(src()).toBe(chosen);
    // Two places disagree: the logo Zeros finds, here the letter.
    await act(async () => root.render(createElement(McpChatLogo, { name: "acme" })));
    expect(src()).toBeNull();
  });
});
