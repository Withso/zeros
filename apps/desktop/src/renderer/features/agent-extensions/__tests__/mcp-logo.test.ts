// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { removeSetting } from "../../../platform/settings";
import { McpLogoStore, type McpLogoDeps } from "../customize/mcp-logo-cache";
import { McpLogo, mcpLogoTargets, useMcpLogoRefresh, type McpLogoSource } from "../customize/mcp-logo";
import { pngLogo } from "./mcp-custom-logo-fixture";

const KEY = "test:mcp-logo-hook";
const PNG = "data:image/png;base64,AAAA";
const linear = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp", auth: "oauth" };
const custom = { name: "custom", transport: "http", url: "https://mcp.example.com/mcp" };

let host: HTMLDivElement;
let root: Root;
let store: McpLogoStore;
let load: ReturnType<typeof vi.fn<(url: string) => Promise<string | null>>>;
let deps: McpLogoDeps;

function Harness({ sources, active, online }: { sources: McpLogoSource[]; active: boolean; online: boolean }) {
  useMcpLogoRefresh(sources, { active, online, store, deps });
  return createElement("div", null, sources.map((source, index) => createElement(McpLogo, { key: index, server: source.server, store })));
}
const render = (props: { sources: McpLogoSource[]; active?: boolean; online?: boolean }) =>
  act(async () => root.render(createElement(Harness, { active: true, online: true, ...props })));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  removeSetting(KEY);
  store = new McpLogoStore(KEY);
  load = vi.fn(async (url: string): Promise<string | null> => (url === "https://linear.app/favicon.ico" ? PNG : null));
  deps = { load, compact: async (src) => src, now: () => 1_000 };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("MCP logos", () => {
  it("merges servers that share a product and waits for reported icons", () => {
    const icons = [{ src: "https://cdn.example.com/icon.png" }];
    expect(mcpLogoTargets([
      { server: custom, iconsSettled: true, fetchHost: false },
      { server: { ...custom, name: "again" }, icons, iconsSettled: true, fetchHost: true },
    ])).toEqual([{ key: expect.stringMatching(/^host:https:\/\/mcp\.example\.com#/), candidates: ["https://cdn.example.com/icon.png", "https://mcp.example.com/favicon.ico"] }]);
    expect(mcpLogoTargets([
      { server: custom, iconsSettled: true, fetchHost: true },
      { server: custom, iconsSettled: false, fetchHost: true },
    ])).toEqual([]);
    expect(mcpLogoTargets([{ server: { name: "local", transport: "stdio", command: "./run.sh" }, iconsSettled: true, fetchHost: true }])).toEqual([]);
  });

  it("tries the other candidates after the icon read fails, keeping a cached logo", async () => {
    const failed = { server: { ...linear, url: "https://mcp.linear.app/sse" }, iconsSettled: true, iconsFailed: true, fetchHost: true };
    expect(mcpLogoTargets([failed, { server: linear, iconsSettled: true, fetchHost: true }]))
      .toEqual([{ key: "catalog:linear", candidates: ["https://linear.app/favicon.ico"], keepCached: true }]);
    expect(mcpLogoTargets([failed, { server: linear, iconsSettled: false, fetchHost: true }])).toEqual([]);

    await render({ sources: [failed] });
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(load).toHaveBeenCalledWith("https://linear.app/favicon.ico");
    expect(host.querySelector("img")?.getAttribute("src")).toBe(PNG);

    const [target] = mcpLogoTargets([failed]);
    expect(store.needsCheck(target!, 1_000 + 365 * 24 * 60 * 60 * 1000)).toBe(false);
    expect(store.needsCheck({ ...target!, keepCached: false }, 1_000 + 365 * 24 * 60 * 60 * 1000)).toBe(true);
  });

  it("refreshes an expired logo once the failed icon read that kept it goes away", async () => {
    const failed = { server: { ...linear, url: "https://mcp.linear.app/sse" }, iconsSettled: true, iconsFailed: true, fetchHost: true };
    const fine = { server: linear, iconsSettled: true, fetchHost: true };
    await render({ sources: [fine] });
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(load).toHaveBeenCalledTimes(1);

    const clock = 1_000 + 365 * 24 * 60 * 60 * 1000;
    deps = { ...deps, now: () => clock };
    await act(async () => root.unmount());
    root = createRoot(host);
    await render({ sources: [failed, fine] });
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(load).toHaveBeenCalledTimes(1);

    // Only keepCached changes: same key, same candidates.
    await render({ sources: [fine] });
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("fetches nothing while hidden, offline or waiting for the gateway, then swaps the tile for the logo", async () => {
    const settled = { server: linear, iconsSettled: true, fetchHost: true };
    await render({ sources: [settled], active: false });
    await render({ sources: [settled], online: false });
    await render({ sources: [{ ...settled, iconsSettled: false }] });
    expect(load).not.toHaveBeenCalled();
    expect(host.querySelector("[data-mcp-letter-tile]")?.textContent).toBe("L");

    await render({ sources: [settled] });
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(load).toHaveBeenCalledTimes(1);
    expect(host.querySelector("img")?.getAttribute("src")).toBe(PNG);

    // A fresh logo is not fetched again on the next open.
    await act(async () => root.unmount());
    root = createRoot(host);
    await render({ sources: [settled] });
    expect(host.querySelector("img")?.getAttribute("src")).toBe(PNG);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("stays on the letter tile when nothing loads", async () => {
    await render({ sources: [{ server: custom, iconsSettled: true, fetchHost: true }] });
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(load).toHaveBeenCalledWith("https://mcp.example.com/favicon.ico");
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("[data-mcp-letter-tile]")?.textContent).toBe("C");
  });

  it("shows a chosen logo over the one found and the letter, and never an SVG or address", async () => {
    const chosen = pngLogo();
    await act(async () => root.render(createElement("div", null,
      createElement(McpLogo, { server: custom, store, custom: chosen }),
      createElement(McpLogo, { server: custom, store, custom: chosen, size: "tile" }),
      createElement(McpLogo, { server: custom, store, custom: `data:image/svg+xml;base64,${btoa("<svg/>")}` }),
      createElement(McpLogo, { server: custom, store, custom: "https://example.com/a.png" }))));
    const images = [...host.querySelectorAll("img")].map((image) => image.getAttribute("src"));
    expect(images).toEqual([chosen, chosen]);
    expect(host.querySelector("[data-mcp-logo-tile] img")?.getAttribute("src")).toBe(chosen);
    expect(host.querySelectorAll("[data-mcp-letter-tile]")).toHaveLength(2);
  });
});
