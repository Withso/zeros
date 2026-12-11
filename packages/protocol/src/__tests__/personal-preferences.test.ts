import { describe, expect, it } from "vitest";
import { modelFavoritesPreferenceSchema, readPersonalPreferences } from "../personal-preferences";

describe("model Favorites", () => {
  const sol = { agentId: "codex", model: "gpt-6.1-sol" };
  const opus = { agentId: "claude", model: "claude-opus-5-5[1m]" };

  it("drops an over-long entry or starter mark and keeps the rest", () => {
    const favorites = {
      v: 2,
      entries: [sol, { agentId: "codex", model: "m".repeat(513) }, { agentId: "a".repeat(257), model: "m" }, opus],
      seeded: ["codex", "c".repeat(257), ...Array.from({ length: 70 }, (_, i) => `agent-${i}`)],
    };
    const parsed = modelFavoritesPreferenceSchema.parse(favorites);
    expect(parsed.entries).toEqual([sol, opus]);
    expect(parsed.seeded).toHaveLength(64);
    expect(parsed.seeded[0]).toBe("codex");
    expect(readPersonalPreferences({ model_favorites: favorites }).preferences.model_favorites?.entries).toEqual([sol, opus]);
  });

  it("keeps entries at the limits", () => {
    const longest = { agentId: "a".repeat(256), model: "m".repeat(512) };
    expect(modelFavoritesPreferenceSchema.parse({ v: 2, entries: [longest], seeded: [] }).entries).toEqual([longest]);
  });
});
