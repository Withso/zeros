// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getSetting, removeSetting, setSetting } from "../../../platform/settings";
import {
  MCP_LOGO_MAX_CANDIDATES,
  MCP_LOGO_MAX_ENTRIES,
  MCP_LOGO_MAX_SOURCE,
  MCP_LOGO_REFRESH_MS,
  MCP_LOGO_RETRY_MS,
  McpLogoStore,
  compactMcpLogo,
  type McpLogoDeps,
} from "../customize/mcp-logo-cache";

const KEY = "test:mcp-logos";
const PNG = (fill: string) => `data:image/png;base64,${fill}`;
const A = PNG("AAAA"), B = PNG("BBBB"), C = PNG("CCCC");
const FAVICON = "https://linear.app/favicon.ico";
const ICON = "https://cdn.example.com/icon.png";

let now = 1_000_000;
function deps(images: Record<string, string | null>, overrides: Partial<McpLogoDeps> = {}): McpLogoDeps & { load: ReturnType<typeof vi.fn> } {
  const load = vi.fn(async (url: string) => images[url] ?? null);
  return { load, compact: async (src) => src, now: () => now, ...overrides } as McpLogoDeps & { load: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  removeSetting(KEY);
  now = 1_000_000;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** An `Image` whose decode fails for the given sources, as a browser's does for bytes that aren't an image. */
function stubImage(broken: readonly string[]) {
  vi.stubGlobal("Image", class {
    src = "";
    naturalWidth = 16;
    naturalHeight = 16;
    decode = async () => { if (broken.includes(this.src)) throw new Error("EncodingError"); };
  });
}

describe("McpLogoStore", () => {
  it("keeps the first candidate that loads and reads it back synchronously after a restart", async () => {
    const store = new McpLogoStore(KEY);
    const target = { key: "catalog:linear", candidates: [FAVICON, ICON] };
    expect(store.get(target.key)).toBeNull();
    expect(store.needsCheck(target, now)).toBe(true);
    const fetches = deps({ [FAVICON]: A, [ICON]: B });
    await store.resolve(target, fetches);
    expect(fetches.load).toHaveBeenCalledTimes(1);
    expect(store.get(target.key)).toBe(A);

    const restarted = new McpLogoStore(KEY);
    expect(restarted.get(target.key)).toBe(A);
    expect(restarted.needsCheck(target, now + 1000)).toBe(false);
  });

  it("falls through failed candidates and uses image data without a fetch", async () => {
    const store = new McpLogoStore(KEY);
    const fetches = deps({});
    await store.resolve({ key: "host:mcp.example.com", candidates: [FAVICON, C] }, fetches);
    expect(fetches.load).toHaveBeenCalledWith(FAVICON);
    expect(fetches.load).toHaveBeenCalledTimes(1);
    expect(store.get("host:mcp.example.com")).toBe(C);
  });

  it("refreshes quietly when due and keeps the old logo when the refresh finds nothing", async () => {
    const store = new McpLogoStore(KEY);
    const target = { key: "catalog:linear", candidates: [FAVICON] };
    await store.resolve(target, deps({ [FAVICON]: A }));
    now += MCP_LOGO_REFRESH_MS;
    expect(store.needsCheck(target, now)).toBe(true);
    const listener = vi.fn();
    store.subscribe(target.key, listener);
    await store.resolve(target, deps({}));
    expect(store.get(target.key)).toBe(A);
    expect(listener).not.toHaveBeenCalled();
    expect(store.needsCheck(target, now + 1)).toBe(false);

    now += MCP_LOGO_REFRESH_MS;
    await store.resolve(target, deps({ [FAVICON]: B }));
    expect(store.get(target.key)).toBe(B);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("retries a miss after a day, and a newly reported better icon right away", async () => {
    const store = new McpLogoStore(KEY);
    const target = { key: "host:mcp.example.com", candidates: ["https://mcp.example.com/favicon.ico"] };
    await store.resolve(target, deps({}));
    expect(store.get(target.key)).toBeNull();
    expect(store.needsCheck(target, now + 1000)).toBe(false);
    expect(store.needsCheck(target, now + MCP_LOGO_RETRY_MS)).toBe(true);

    const withIcon = { key: target.key, candidates: [ICON, ...target.candidates] };
    expect(store.needsCheck(withIcon, now + 1000)).toBe(true);
    await store.resolve(withIcon, deps({ [ICON]: B }));
    expect(store.get(target.key)).toBe(B);
    // Icons not reported yet don't swap the logo for a lower candidate.
    expect(store.needsCheck(target, now + 1000)).toBe(false);
    expect(store.needsCheck({ key: target.key, candidates: [] }, now + MCP_LOGO_REFRESH_MS)).toBe(false);
  });

  it("waits out the retry interval for an unchanged list longer than the candidate bound", async () => {
    const store = new McpLogoStore(KEY);
    const candidates = Array.from({ length: MCP_LOGO_MAX_CANDIDATES + 1 }, (_, index) => `https://cdn.example.com/${index}.png`);
    const target = { key: "catalog:linear", candidates };
    const fetches = deps({});
    await store.resolve(target, fetches);
    expect(fetches.load).toHaveBeenCalledTimes(MCP_LOGO_MAX_CANDIDATES);
    expect(store.needsCheck(target, now + 1000)).toBe(false);
    expect(store.needsCheck(target, now + MCP_LOGO_RETRY_MS)).toBe(true);
  });

  it("shares one resolution per key", async () => {
    const store = new McpLogoStore(KEY);
    let release!: (value: string) => void;
    const load = vi.fn(() => new Promise<string>((resolve) => { release = resolve; }));
    const target = { key: "catalog:linear", candidates: [FAVICON] };
    const first = store.resolve(target, deps({}, { load }));
    const second = store.resolve(target, deps({}, { load }));
    expect(second).toBe(first);
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    release(A);
    await first;
    expect(load).toHaveBeenCalledTimes(1);
    expect(store.get(target.key)).toBe(A);
  });

  it("runs one follow-up with the latest target when other candidates arrive mid-resolution", async () => {
    const store = new McpLogoStore(KEY);
    const releases: Array<(value: string | null) => void> = [];
    const load = vi.fn((_url: string) => new Promise<string | null>((resolve) => { releases.push(resolve); }));
    const first = { key: "host:mcp.example.com", candidates: ["https://mcp.example.com/favicon.ico"] };
    const running = store.resolve(first, deps({}, { load }));
    const older = store.resolve({ key: first.key, candidates: ["https://cdn.example.com/older.png", ...first.candidates] }, deps({}, { load }));
    const latest = store.resolve({ key: first.key, candidates: [ICON, ...first.candidates] }, deps({}, { load }));
    expect(latest).toBe(older);
    expect(store.resolve(first, deps({}, { load }))).toBe(running);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    releases[0]!(null);
    await running;
    expect(store.get(first.key)).toBeNull();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(load).toHaveBeenLastCalledWith(ICON);
    releases[1]!(B);
    await latest;
    expect(load).toHaveBeenCalledTimes(2);
    expect(store.get(first.key)).toBe(B);
  });

  it("starts no fetch or queued follow-up once the page that asked is gone", async () => {
    const store = new McpLogoStore(KEY);
    let shown = true;
    let release!: (value: string | null) => void;
    const load = vi.fn((_url: string) => new Promise<string | null>((resolve) => { release = resolve; }));
    const first = { key: "host:mcp.example.com", candidates: ["https://mcp.example.com/favicon.ico", "https://mcp.example.com/other.png"] };
    const running = store.resolve(first, deps({}, { load, active: () => shown }));
    const queued = store.resolve({ key: first.key, candidates: [ICON, ...first.candidates] }, deps({}, { load, active: () => shown }));
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    shown = false;
    release(null);
    await running;
    await queued;
    expect(load).toHaveBeenCalledTimes(1);
    // Nothing was recorded, so the logo is still due when the page comes back.
    expect(store.needsCheck(first, now)).toBe(true);
  });

  it("keeps a shared resolution going while any page that joined it is still shown", async () => {
    const store = new McpLogoStore(KEY);
    let firstShown = true;
    const releases: Array<(value: string | null) => void> = [];
    const load = vi.fn((_url: string) => new Promise<string | null>((resolve) => { releases.push(resolve); }));
    const target = { key: "host:mcp.example.com", candidates: ["https://mcp.example.com/favicon.ico", ICON] };
    const first = store.resolve(target, deps({}, { load, active: () => firstShown }));
    const second = store.resolve(target, deps({}, { load, active: () => true }));
    expect(second).toBe(first);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    firstShown = false;
    releases[0]!(null);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(load).toHaveBeenLastCalledWith(ICON);
    releases[1]!(B);
    await first;
    expect(store.get(target.key)).toBe(B);
  });

  it("never stores a remote address, unsafe data or an image it couldn't shrink", async () => {
    const store = new McpLogoStore(KEY);
    await store.resolve({ key: "a", candidates: [FAVICON] }, deps({ [FAVICON]: "https://linear.app/redirected.png" }));
    expect(store.get("a")).toBeNull();
    await store.resolve({ key: "b", candidates: [FAVICON] }, deps({ [FAVICON]: "data:text/html;base64,AAAA" }));
    expect(store.get("b")).toBeNull();
    const large = PNG("A".repeat(MCP_LOGO_MAX_SOURCE + 4));
    await store.resolve({ key: "c", candidates: [FAVICON] }, deps({ [FAVICON]: large }, { compact: async () => null }));
    expect(store.get("c")).toBeNull();
    await store.resolve({ key: "d", candidates: [FAVICON] }, deps({ [FAVICON]: large }, { compact: async () => A }));
    expect(store.get("d")).toBe(A);
    await store.resolve({ key: "e", candidates: [FAVICON] }, deps({}, { load: async () => { throw new Error("offline"); } }));
    expect(store.get("e")).toBeNull();
  });

  it("decodes every image before keeping it and falls through to the next candidate", async () => {
    stubImage([A]);
    expect(await compactMcpLogo(A)).toBeNull();
    expect(await compactMcpLogo(B)).toBe(B);
    const store = new McpLogoStore(KEY);
    await store.resolve({ key: "catalog:linear", candidates: [A, FAVICON] }, deps({ [FAVICON]: B }, { compact: compactMcpLogo }));
    expect(store.get("catalog:linear")).toBe(B);
  });

  it("drops malformed or remote stored entries and bounds what it keeps", async () => {
    setSetting(KEY, { v: 1, entries: {
      good: { src: A, from: null, tried: [], at: 1 },
      remote: { src: FAVICON, from: null, tried: [], at: 1 },
      broken: { src: 42, at: 1 },
      undated: { src: A },
    } });
    const store = new McpLogoStore(KEY);
    expect(store.get("good")).toBe(A);
    expect(store.get("remote")).toBeNull();
    for (let index = 0; index < MCP_LOGO_MAX_ENTRIES + 4; index++) {
      now += 1;
      await store.resolve({ key: `k${index}`, candidates: [B] }, deps({}));
    }
    const stored = getSetting<{ entries: Record<string, unknown> }>(KEY, { entries: {} });
    expect(Object.keys(stored.entries)).toHaveLength(MCP_LOGO_MAX_ENTRIES);
    expect(stored.entries.good).toBeUndefined();
    expect(stored.entries[`k${MCP_LOGO_MAX_ENTRIES + 3}`]).toBeDefined();
  });

  it("ignores storage from another version", () => {
    setSetting(KEY, { v: 2, entries: { good: { src: A, from: null, tried: [], at: 1 } } });
    expect(new McpLogoStore(KEY).get("good")).toBeNull();
  });
});
