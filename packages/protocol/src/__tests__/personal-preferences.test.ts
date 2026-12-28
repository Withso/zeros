import { describe, expect, it } from "vitest";
import {
  isOlderPersonalPreferencesRevision,
  modelFavoritesPreferenceSchema,
  readPersonalPreferences,
} from "../personal-preferences";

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

describe("store answer order", () => {
  it("orders answers within one engine run only", () => {
    const applied = { boot: "run-1", seq: 5 };
    expect(isOlderPersonalPreferencesRevision({ boot: "run-1", seq: 4 }, applied)).toBe(true);
    expect(isOlderPersonalPreferencesRevision({ boot: "run-1", seq: 5 }, applied)).toBe(false);
    expect(isOlderPersonalPreferencesRevision({ boot: "run-2", seq: 0 }, applied)).toBe(false);
    expect(isOlderPersonalPreferencesRevision({ boot: "run-1", seq: 0 }, null)).toBe(false);
  });
});

describe("code font", () => {
  it("reads one family without changing the appearance document", () => {
    const code_font = { v: 1, family: 'Mono "É", 日本語' };
    expect(readPersonalPreferences({ code_font }).preferences).toEqual({ code_font });
  });

  it.each([null, 42, {}, { v: 2, family: "Future" }, ...[
    1, "", " ", "Geist Mono", ".Hidden", "a\nb", "x".repeat(129), "a; } body {", "bad\ud800",
  ].map(family => ({ v: 1, family }))])("ignores an unreadable family %j", code_font => {
    expect(readPersonalPreferences({ code_font, send_key: "enter" })).toEqual({
      ignored: ["code_font"], preferences: { send_key: "enter" },
    });
  });
});
