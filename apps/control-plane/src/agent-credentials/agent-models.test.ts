import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cloudAgentModels, cloudAgentModelAllowed, cloudAgentCatalog, cloudAgentPickerCatalog } from "./agent-models.js";

describe("standalone control-plane provider catalog", () => {
  it("mirrors API effort levels from the same catalog without inventing provider capabilities", () => {
    const catalog = JSON.parse(readFileSync(new URL("../../../../catalogs/models-v1.json", import.meta.url), "utf8"));
    expect(cloudAgentCatalog()).toEqual(Object.entries(catalog.families).map(([agent, models]) => ({ agent,
      models: (models as { value: string; effortLevels?: string[] }[]).map(model => ({ id: model.value,
        ...(model.effortLevels?.length ? { effortLevels: model.effortLevels } : {}) })),
    })));
  });
  it("mirrors the desktop picker's labels, effort defaults, live-only rows and default models", () => {
    const catalog = JSON.parse(readFileSync(new URL("../../../../catalogs/models-v1.json", import.meta.url), "utf8"));
    type Row = { value: string; label: string; effortLevels?: string[]; defaultEffort?: string; liveRequired?: boolean; supportsFast?: boolean };
    expect(cloudAgentPickerCatalog().map(family => ({ ...family, models: family.models.map(({ newRuntime: _new, ...model }) => model) }))).toEqual(Object.entries(catalog.families).map(([agent, models]) => ({ agent,
      defaultModel: catalog.defaultFavorites[agent], aliases: catalog.aliases?.[agent] ?? {},
      models: (models as Row[]).map(model => ({ id: model.value, label: model.label,
        ...(model.effortLevels?.length ? { effortLevels: model.effortLevels } : {}),
        ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
        ...(model.supportsFast ? { supportsFast: true } : {}),
        ...(model.liveRequired ? { liveRequired: true } : {}) })),
    })));
  });
  it("matches the curated model identities shipped to the desktop", () => {
    const catalog = JSON.parse(readFileSync(new URL("../../../../catalogs/models-v1.json", import.meta.url), "utf8"));
    for (const [provider, models] of Object.entries(catalog.families))
      expect(cloudAgentModels(provider)).toEqual((models as { value: string }[]).map(model => model.value));
  });
  it("bounds all-model consent to its provider and preserves explicit legacy lists", () => {
    expect(cloudAgentModelAllowed("cursor-api-key", "grok-4.7", ["grok-4.6"], true)).toBe(true);
    expect(cloudAgentModelAllowed("cursor-api-key", "gpt-daybreak-blue-latest", ["grok-4.6"], true)).toBe(false);
    expect(cloudAgentModelAllowed("cursor-api-key", "unqualified", ["unqualified"], true)).toBe(false);
    expect(cloudAgentModelAllowed("cursor-api-key", "legacy-model", ["legacy-model"], false)).toBe(true);
    expect(cloudAgentModels("unknown")).toEqual([]);
  });
  it("admits Haiku 5.5 under existing all-model consent without expanding explicit grants", () => {
    for (const kind of ["claude-api-key", "claude-setup-token"]) {
      expect(cloudAgentModelAllowed(kind, "claude-haiku-5-5", ["claude-haiku-4-5"], true)).toBe(true);
      expect(cloudAgentModelAllowed(kind, "claude-haiku-5-5", ["claude-haiku-4-5"], false)).toBe(false);
      expect(cloudAgentModelAllowed(kind, "claude-haiku-4-5", ["claude-haiku-4-5"], false)).toBe(true);
    }
  });
  it("admits GPT-6.1 Terra under existing all-model consent without expanding explicit grants", () => {
    for (const kind of ["codex-api-key", "codex-chatgpt"]) {
      expect(cloudAgentModelAllowed(kind, "gpt-6.1-terra", ["gpt-6.1-sol"], true)).toBe(true);
      expect(cloudAgentModelAllowed(kind, "gpt-6.1-terra", ["gpt-6.1-sol"], false)).toBe(false);
      expect(cloudAgentModelAllowed(kind, "gpt-6.1-sol", ["gpt-6.1-sol"], false)).toBe(true);
    }
  });
});
