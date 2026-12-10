import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const load = vi.fn();
vi.mock("../acp-model-inventory-client", () => ({ loadAcpModelInventory: (input: unknown) => load(input) }));

let values: Map<string, string>;
beforeEach(() => {
  values = new Map();
  load.mockReset();
  (globalThis as { localStorage?: Storage }).localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, String(value)),
    removeItem: (key) => void values.delete(key),
    clear: () => values.clear(),
    key: () => null,
    length: 0,
  };
});
afterEach(() => {
  delete (globalThis as { localStorage?: Storage }).localStorage;
});

async function fresh() {
  vi.resetModules();
  return import("../account-model-cache");
}

const neon = { models: [{ value: "gemini-4-neon", label: "Gemini 4 Neon" }] };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("account model cache", () => {
  it("keeps the list across app runs, so a reader never waits for a read", async () => {
    let cache = await fresh();
    load.mockResolvedValue(neon);
    cache.refreshAccountModels("antigravity", "personal", 1);
    await flush();
    expect(cache.getAccountModels("antigravity", "personal")).toEqual(neon);
    cache = await fresh();
    expect(cache.getAccountModels("antigravity", "personal")).toEqual(neon);
  });

  it("reads once per sign-in revision and keeps the saved list when a read fails", async () => {
    const cache = await fresh();
    load.mockResolvedValue(neon);
    cache.refreshAccountModels("antigravity", "personal", 1);
    await flush();
    cache.refreshAccountModels("antigravity", "personal", 1);
    expect(load).toHaveBeenCalledTimes(1);
    load.mockRejectedValue(new Error("offline"));
    cache.refreshAccountModels("antigravity", "personal", 2);
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.getAccountModels("antigravity", "personal")).toEqual(neon);
  });

  it("keeps one list per owner and ignores an unchanged read", async () => {
    const cache = await fresh();
    cache.saveAccountModels("antigravity", "personal", neon);
    const saved = cache.getAccountModels("antigravity", "personal");
    cache.saveAccountModels("antigravity", "personal", { models: [{ value: "gemini-4-neon", label: "Gemini 4 Neon" }] });
    expect(cache.getAccountModels("antigravity", "personal")).toBe(saved);
    expect(cache.getAccountModels("antigravity", "org-1")).toBeNull();
  });
});
