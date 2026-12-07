import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const opus = { agentId: "claude", model: "claude-opus-5-5[1m]" };
const sonnet = { agentId: "claude", model: "claude-sonnet-5-5[1m]" };
const sol = { agentId: "codex", model: "gpt-6.1-sol" };
const grok = { agentId: "cursor", model: "grok-4.7" };
const fable = { agentId: "claude", model: "claude-fable-5-2" };
const acp = { agentId: "acme-agent", model: "acme-large" };

let values: Map<string, string>;

beforeEach(() => {
  values = new Map();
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
  const dock = await import("../model-dock");
  const favorites = await import("../model-favorites");
  return { ...dock, ...favorites };
}

describe("model dock", () => {
  it("starts with today's default as the only tile, holding the stamp", async () => {
    values.set("zeros-default-model-selection", JSON.stringify({ agentId: "claude", model: null }));
    const { getModelDock } = await fresh();
    expect(getModelDock()).toEqual({ entries: [opus], defaultIndex: 0 });
  });

  it("docks the catalog model a saved alias resolves to and keeps the saved alias", async () => {
    values.set("zeros-default-model-selection", JSON.stringify({ agentId: "claude", model: "opus" }));
    const { getModelDock, getFavoriteSelection } = await fresh();
    const { resolveModelOption } = await import("../model-catalog");
    const resolved = resolveModelOption("claude", "opus", null)?.value;
    expect(resolved).toMatch(/^claude-opus-/);
    expect(getModelDock()).toEqual({ entries: [{ agentId: "claude", model: resolved }], defaultIndex: 0 });
    expect(getFavoriteSelection()).toEqual({ agentId: "claude", model: "opus" });
  });

  it("keeps a default that sits outside the Dock when a model is added", async () => {
    values.set("zeros-model-dock", JSON.stringify({ v: 1, entries: [opus] }));
    values.set("zeros-default-model-selection", JSON.stringify({ agentId: "cursor", model: "grok-4.7" }));
    const { addToDock, getModelDock, getFavoriteSelection } = await fresh();
    expect(addToDock(sol)).toBe(true);
    expect(getFavoriteSelection()).toEqual({ agentId: "cursor", model: "grok-4.7" });
    expect(getModelDock()).toEqual({ entries: [opus, sol], defaultIndex: -1 });
  });

  it("starts empty with no stamp when nothing was ever chosen", async () => {
    const { getModelDock } = await fresh();
    expect(getModelDock()).toEqual({ entries: [], defaultIndex: -1 });
  });

  it("adds up to five, never twice, and the first one added takes the stamp", async () => {
    const { addToDock, getModelDock, getFavoriteSelection } = await fresh();
    expect(addToDock(sol)).toBe(true);
    expect(getFavoriteSelection()).toEqual({ agentId: "codex", model: "gpt-6.1-sol" });
    expect(addToDock(sol)).toBe(false);
    for (const entry of [opus, sonnet, grok, fable]) expect(addToDock(entry)).toBe(true);
    expect(addToDock(acp)).toBe(false);
    expect(getModelDock()).toEqual({ entries: [sol, opus, sonnet, grok, fable], defaultIndex: 0 });
  });

  it("keeps the stamp on its model when tiles move, and moves it with Make default", async () => {
    const { addToDock, moveInDock, makeDefault, getModelDock } = await fresh();
    addToDock(opus);
    addToDock(sol);
    addToDock(grok);
    moveInDock(0, 2);
    expect(getModelDock()).toEqual({ entries: [sol, grok, opus], defaultIndex: 2 });
    makeDefault(1);
    expect(getModelDock().defaultIndex).toBe(1);
  });

  it("hands the stamp to the next tile when its tile is removed, and keeps the last tile", async () => {
    const { addToDock, removeFromDock, getModelDock } = await fresh();
    addToDock(opus);
    addToDock(sol);
    addToDock(grok);
    expect(removeFromDock(0)).toBe(true);
    expect(getModelDock()).toEqual({ entries: [sol, grok], defaultIndex: 0 });
    removeFromDock(0);
    expect(getModelDock()).toEqual({ entries: [grok], defaultIndex: 0 });
    expect(removeFromDock(0)).toBe(false);
  });

  it("never gives the stamp to an extension agent", async () => {
    const { addToDock, makeDefault, getModelDock, canBeDefault } = await fresh();
    addToDock(acp);
    expect(canBeDefault(acp)).toBe(false);
    makeDefault(0);
    expect(getModelDock().defaultIndex).toBe(-1);
    addToDock(opus);
    expect(getModelDock().defaultIndex).toBe(1);
  });

  it("drops malformed and duplicate saved entries", async () => {
    values.set(
      "zeros-model-dock",
      JSON.stringify({ v: 1, entries: [opus, opus, { agentId: "", model: "x" }, { agentId: "codex" }, sol] }),
    );
    const { getModelDock } = await fresh();
    expect(getModelDock().entries).toEqual([opus, sol]);
  });

  it("follows the default when it changes elsewhere", async () => {
    const { addToDock, getModelDock, setFavoriteModel } = await fresh();
    addToDock(opus);
    addToDock(sol);
    setFavoriteModel("codex", "gpt-6.1-sol");
    expect(getModelDock().defaultIndex).toBe(1);
  });
});

describe("model dock before anything was chosen", () => {
  it("shows the implicit default with the stamp, without saving it", async () => {
    const { setImplicitDefault, getModelDock } = await fresh();
    setImplicitDefault(sol);
    expect(getModelDock()).toEqual({ entries: [sol], defaultIndex: 0 });
    expect(values.has("zeros-model-dock")).toBe(false);
    expect(values.has("zeros-default-model-selection")).toBe(false);
  });

  it("saves the stamp the user saw on the first edit", async () => {
    const { setImplicitDefault, addToDock, getModelDock, getFavoriteSelection } = await fresh();
    setImplicitDefault(sol);
    addToDock(opus);
    expect(getModelDock()).toEqual({ entries: [sol, opus], defaultIndex: 0 });
    expect(getFavoriteSelection()).toEqual({ agentId: "codex", model: "gpt-6.1-sol" });
    setImplicitDefault(grok);
    expect(getModelDock().defaultIndex).toBe(0);
  });

  it("never offers an extension agent as the implicit default", async () => {
    const { setImplicitDefault, getModelDock } = await fresh();
    setImplicitDefault(acp);
    expect(getModelDock()).toEqual({ entries: [], defaultIndex: -1 });
  });
});
