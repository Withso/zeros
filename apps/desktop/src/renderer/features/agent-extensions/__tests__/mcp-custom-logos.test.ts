// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { removeSetting } from "../../../platform/settings";
import { McpCustomLogoStore, MCP_CUSTOM_LOGOS_MAX_ENTRIES } from "../customize/mcp-custom-logos";
import { pngLogo } from "./mcp-custom-logo-fixture";

const KEY = "test:mcp-custom-logos";
const linear = pngLogo(32, 32), other = pngLogo(48, 48);
let store: McpCustomLogoStore;

beforeEach(() => {
  removeSetting(KEY);
  store = new McpCustomLogoStore(KEY);
});

describe("chosen MCP logos for the chat", () => {
  it("finds a server's chosen logo by its name in any place, and keeps it on this device", () => {
    store.remember("local", [{ name: "Linear", logo: linear }, { name: "files", logo: null }]);
    expect(store.forName("linear")).toBe(linear);
    expect(store.forName(" LINEAR ")).toBe(linear);
    expect(store.forName("files")).toBeNull();
    const again = new McpCustomLogoStore(KEY);
    expect(again.forName("linear")).toBe(linear);
  });

  it("reads only the places asked for, and shows none where places disagree", () => {
    store.remember("local", [{ name: "linear", logo: linear }]);
    store.remember("org:a", [{ name: "linear", logo: other }]);
    expect(store.forName("linear", ["org:a"])).toBe(other);
    expect(store.forName("linear", ["org:b"])).toBeNull();
    expect(store.forName("linear")).toBeNull();
    store.remember("org:a", [{ name: "linear", logo: linear }]);
    expect(store.forName("linear")).toBe(linear);
  });

  it("replaces a place's logos, so a Reset forgets the old one, and tells subscribers", () => {
    const listener = vi.fn();
    store.subscribe(listener);
    store.remember("org:a", [{ name: "linear", logo: linear }]);
    const seen = store.snapshot();
    store.remember("org:a", [{ name: "linear", logo: linear }]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.snapshot()).toBe(seen);
    store.remember("org:a", [{ name: "linear" }]);
    expect(store.forName("linear")).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("keeps only PNG logos, and a bounded number", () => {
    store.remember("local", [{ name: "svg", logo: `data:image/svg+xml;base64,${btoa("<svg/>")}` }, { name: "web", logo: "https://example.com/a.png" }]);
    expect(store.forName("svg")).toBeNull();
    expect(store.forName("web")).toBeNull();
    store.remember("org:a", Array.from({ length: MCP_CUSTOM_LOGOS_MAX_ENTRIES }, (_, index) => ({ name: `old-${index}`, logo: linear })));
    store.remember("local", [{ name: "new", logo: other }]);
    expect(store.forName("new")).toBe(other);
    expect(Array.from({ length: MCP_CUSTOM_LOGOS_MAX_ENTRIES }, (_, index) => store.forName(`old-${index}`)).filter(Boolean)).toHaveLength(MCP_CUSTOM_LOGOS_MAX_ENTRIES - 1);
  });
});
