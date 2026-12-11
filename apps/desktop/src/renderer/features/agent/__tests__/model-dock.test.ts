import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const opus = { agentId: "claude", model: "claude-opus-5-5[1m]" };
const sonnet = { agentId: "claude", model: "claude-sonnet-5-5[1m]" };
const sol = { agentId: "codex", model: "gpt-6.1-sol" };
const grok = { agentId: "cursor", model: "grok-4.7" };
const fable = { agentId: "claude", model: "claude-fable-5-2[1m]" };
const acp = { agentId: "acme-agent", model: "acme-large" };
const sol62 = { agentId: "codex", model: "gpt-6.2-sol" };
const astra = { agentId: "codex", model: "gpt-6.2-astra" };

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
  const preferences = await import("../model-preferences");
  return { ...dock, ...favorites, getModelPreference: preferences.getModelPreference };
}

describe("favorites", () => {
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

  it("adds up to seven, never twice, and the first one added takes the stamp", async () => {
    const { addFavorite, getFavorites, getFavoriteSelection, FAVORITES_SIZE } = await fresh();
    expect(FAVORITES_SIZE).toBe(7);
    expect(addFavorite(sol)).toBe(true);
    expect(getFavoriteSelection()).toEqual({ agentId: "codex", model: "gpt-6.1-sol" });
    expect(addFavorite(sol)).toBe(false);
    for (const entry of [opus, sonnet, grok, fable, sol62, astra]) expect(addFavorite(entry)).toBe(true);
    expect(addFavorite(acp)).toBe(false);
    expect(getFavorites()).toEqual({ entries: [sol, opus, sonnet, grok, fable, sol62, astra], defaultIndex: 0 });
  });

  it("keeps the stamp on its model when tiles move, and moves it with Make default", async () => {
    const { addFavorite, moveFavorite, makeDefault, getFavorites } = await fresh();
    addFavorite(opus);
    addFavorite(sol);
    addFavorite(grok);
    moveFavorite(0, 2);
    expect(getFavorites()).toEqual({ entries: [sol, grok, opus], defaultIndex: 2 });
    makeDefault(1);
    expect(getFavorites().defaultIndex).toBe(1);
  });

  it("hands a removed default's stamp to the next favorite in the default order, and keeps the last tile", async () => {
    const { addFavorite, removeFavorite, getFavorites } = await fresh();
    addFavorite(opus);
    addFavorite(grok);
    addFavorite(sol);
    expect(removeFavorite(0)).toBe(true);
    expect(getFavorites()).toEqual({ entries: [grok, sol], defaultIndex: 1 });
    removeFavorite(1);
    expect(getFavorites()).toEqual({ entries: [grok], defaultIndex: 0 });
    expect(removeFavorite(0)).toBe(false);
  });

  it("swaps a tile in place and keeps its spot and stamp", async () => {
    const { addFavorite, replaceFavorite, getFavorites } = await fresh();
    addFavorite(opus);
    addFavorite(sol);
    expect(replaceFavorite(0, fable)).toBe(true);
    expect(getFavorites()).toEqual({ entries: [fable, sol], defaultIndex: 0 });
    expect(replaceFavorite(0, sol)).toBe(false);
  });

  it("never gives the stamp to an extension agent", async () => {
    const { addFavorite, makeDefault, getFavorites, canBeDefault } = await fresh();
    addFavorite(acp);
    expect(canBeDefault(acp)).toBe(false);
    makeDefault(0);
    expect(getFavorites().defaultIndex).toBe(-1);
    addFavorite(opus);
    expect(getFavorites().defaultIndex).toBe(1);
  });

  it("lets Antigravity and OpenCode models hold the stamp", async () => {
    const { canBeDefault } = await fresh();
    expect(canBeDefault({ agentId: "antigravity", model: "gemini-4-neon" })).toBe(true);
    expect(canBeDefault({ agentId: "opencode", model: "big-pickle" })).toBe(true);
  });

  it("drops malformed and duplicate saved entries", async () => {
    values.set(
      "zeros-model-dock",
      JSON.stringify({ v: 1, entries: [opus, opus, { agentId: "", model: "x" }, { agentId: "codex" }, sol] }),
    );
    const { getFavorites } = await fresh();
    expect(getFavorites().entries).toEqual([opus, sol]);
  });

  it("follows the default when it changes elsewhere", async () => {
    const { addFavorite, getFavorites, setFavoriteModel } = await fresh();
    addFavorite(opus);
    addFavorite(sol);
    setFavoriteModel("codex", "gpt-6.1-sol");
    expect(getFavorites().defaultIndex).toBe(1);
  });
});

const claudeAgent = { id: "claude", models: [{ value: "claude-opus-5-5[1m]", label: "Opus 5.5" }, { value: "claude-fable-5-2", label: "Fable 5.2" }] };
const codexAgent = { id: "codex", models: [{ value: "gpt-6.1-sol", label: "GPT-6.1 Sol" }, { value: "gpt-6.2-sol", label: "GPT-6.2 Sol" }] };
const cursorAgent = { id: "cursor", models: [{ value: "grok-4.7", label: "Grok 4.7" }] };
const antigravityAgent = { id: "antigravity", models: [{ value: "gemini-4-carbon", label: "Gemini 4 Carbon" }, { value: "gemini-4-neon", label: "Gemini 4 Neon" }] };

describe("starter favorites and the default order", () => {
  it("adds each connected agent's starter once, in the default order, with its effort", async () => {
    const { syncConnectedAgents, getFavorites, getFavoriteSelection, getModelPreference } = await fresh();
    syncConnectedAgents([cursorAgent, antigravityAgent, codexAgent, claudeAgent]);
    expect(getFavorites()).toEqual({
      entries: [opus, sol62, grok, { agentId: "antigravity", model: "gemini-4-neon" }],
      defaultIndex: 0,
    });
    expect(getFavoriteSelection()).toEqual({ agentId: "claude", model: "claude-opus-5-5[1m]" });
    expect(getModelPreference("codex", "gpt-6.2-sol")?.effort).toBe("high");
    expect(getModelPreference("cursor", "grok-4.7")?.effort).toBe("high");
  });

  it("keeps a removed starter removed", async () => {
    const { syncConnectedAgents, removeFavorite, getFavorites } = await fresh();
    syncConnectedAgents([claudeAgent, codexAgent]);
    removeFavorite(1);
    syncConnectedAgents([claudeAgent, codexAgent]);
    expect(getFavorites().entries).toEqual([opus]);
  });

  it("adds a later agent's starter at the end without taking the stamp", async () => {
    const { syncConnectedAgents, getFavorites } = await fresh();
    syncConnectedAgents([codexAgent]);
    expect(getFavorites()).toEqual({ entries: [sol62], defaultIndex: 0 });
    syncConnectedAgents([codexAgent, claudeAgent]);
    expect(getFavorites()).toEqual({ entries: [sol62, opus], defaultIndex: 0 });
  });

  it("moves the stamp to the next connected agent and leaves it there when the first comes back", async () => {
    const { syncConnectedAgents, getFavorites } = await fresh();
    syncConnectedAgents([claudeAgent, codexAgent]);
    expect(getFavorites().defaultIndex).toBe(0);
    syncConnectedAgents([codexAgent]);
    expect(getFavorites()).toEqual({ entries: [opus, sol62], defaultIndex: 1 });
    syncConnectedAgents([claudeAgent, codexAgent]);
    expect(getFavorites().defaultIndex).toBe(1);
  });

  it("waits for an agent's model list before offering its starter", async () => {
    const { syncConnectedAgents, getFavorites } = await fresh();
    syncConnectedAgents([{ id: "antigravity", models: [] }]);
    expect(getFavorites().entries).toEqual([]);
    syncConnectedAgents([antigravityAgent]);
    expect(getFavorites().entries).toEqual([{ agentId: "antigravity", model: "gemini-4-neon" }]);
  });

  it("changes nothing when no agent is connected", async () => {
    values.set("zeros-default-model-selection", JSON.stringify({ agentId: "claude", model: null }));
    const { syncConnectedAgents, getFavoriteSelection } = await fresh();
    syncConnectedAgents([]);
    expect(getFavoriteSelection()).toEqual({ agentId: "claude", model: null });
  });

  it("does not add starters to full favorites", async () => {
    const { addFavorite, syncConnectedAgents, getFavorites } = await fresh();
    for (const entry of [sol, sonnet, grok, fable, astra, acp, { agentId: "claude", model: "claude-haiku-4-5" }]) addFavorite(entry);
    syncConnectedAgents([claudeAgent]);
    expect(getFavorites().entries).toHaveLength(7);
    expect(getFavorites().entries).not.toContainEqual(opus);
  });
});

describe("favorites kept in the store", () => {
  it("saves each edit for the store, and follows Favorites the store answers with", async () => {
    const { addFavorite, getFavorites, subscribeFavorites } = await fresh();
    const prefs = await import("../../../platform/personal-preferences");
    addFavorite(opus);
    expect(prefs.pendingPreferences().get("model_favorites")?.value).toEqual({ v: 2, entries: [opus], seeded: [] });
    const notified = vi.fn();
    subscribeFavorites(notified);
    // Another window or process saved a different list; the sync hands it over.
    prefs.acceptPersonalPreferences({ model_favorites: { v: 2, entries: [sol, opus], seeded: ["codex"] } }, prefs.pendingPreferences());
    expect(getFavorites().entries).toEqual([sol, opus]);
    expect(notified).toHaveBeenCalled();
    expect(JSON.parse(values.get("zeros-model-dock")!)).toEqual({ v: 2, entries: [sol, opus], seeded: ["codex"] });
  });

  it("starts from the default when the store holds a newer build's Favorites", async () => {
    values.set("zeros-default-model-selection", JSON.stringify({ agentId: "claude", model: null }));
    // Shaped like today's list, so only the version says this build cannot read it.
    values.set("zeros-model-dock", JSON.stringify({ v: 3, entries: [sol], seeded: [] }));
    const { getFavorites } = await fresh();
    expect(getFavorites()).toEqual({ entries: [opus], defaultIndex: 0 });
    // The same when the store answers with it.
    const prefs = await import("../../../platform/personal-preferences");
    values.set("zeros-model-dock", JSON.stringify({ v: 2, entries: [sol], seeded: [] }));
    prefs.acceptPersonalPreferences({ model_favorites: { v: 3, entries: [sol], seeded: [] } }, new Map());
    expect(getFavorites()).toEqual({ entries: [opus], defaultIndex: 0 });
  });

  it("drops an over-long entry and keeps the rest of the list", async () => {
    values.set("zeros-default-model-selection", JSON.stringify({ agentId: "claude", model: null }));
    const long = { agentId: "codex", model: `gpt-${"x".repeat(600)}` };
    values.set("zeros-model-dock", JSON.stringify({ v: 2, entries: [sol, long, opus], seeded: ["codex"] }));
    const { getFavorites } = await fresh();
    expect(getFavorites()).toEqual({ entries: [sol, opus], defaultIndex: 1 });
  });

  it("ignores a corrupt saved value", async () => {
    values.set("zeros-default-model-selection", JSON.stringify({ agentId: "claude", model: null }));
    values.set("zeros-model-dock", "{not json");
    const { getFavorites } = await fresh();
    expect(getFavorites()).toEqual({ entries: [opus], defaultIndex: 0 });
  });
});
