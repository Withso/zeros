import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { envForChatSettings, type modelsForAgent } from "../model-catalog";
import {
  MAX_MODEL_PREFERENCES,
  rememberedModelContext,
  defaultEffortForLevels,
  getModelPreference,
  replaceModelPreferences,
  resolveModelConfiguration,
  serializeModelPreferences,
  setModelPreference,
} from "../model-preferences";
import { setFavoriteModel } from "../model-favorites";

function installLocalStorage(): void {
  const store = new Map<string, string>();
  const fake = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  };
  (globalThis as { localStorage?: Storage }).localStorage =
    fake as unknown as Storage;
}

describe("per-model effort and fast preferences", () => {
  beforeEach(() => installLocalStorage());
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("defaults every model to High (or its equivalent) with Fast off", () => {
    expect(defaultEffortForLevels(["max", "low"])).toBe("max");
    expect(defaultEffortForLevels([])).toBe("high");
    expect(
      resolveModelConfiguration("claude", "claude-opus-5[1m]", null),
    ).toEqual({
      effort: "high",
      fast: false,
    });
    expect(resolveModelConfiguration("codex", "gpt-6.2-sol", null)).toEqual({
      effort: "high",
      fast: false,
    });
    expect(resolveModelConfiguration("cursor", "composer-2.5", null)).toEqual({
      effort: "high",
      fast: false,
    });
  });

  it("lowers a remembered Claude tier above the organization's cap to the highest allowed one", () => {
    const capped = { protocolVersion: 1, _meta: { models: [
      { value: "claude-fable-5-2[1m]", label: "Fable 5.2", effortLevels: ["low", "medium", "high"] },
    ] } } as unknown as Parameters<typeof resolveModelConfiguration>[2];
    setModelPreference("claude", "claude-fable-5-2[1m]", { effort: "max" });
    expect(resolveModelConfiguration("claude", "claude-fable-5-2[1m]", capped).effort).toBe("high");
  });

  it("uses Haiku 5.5's native Medium default only when no effort is remembered", () => {
    expect(resolveModelConfiguration("claude", "claude-haiku-5-5")).toEqual({ effort: "medium", fast: false });
    expect(resolveModelConfiguration("claude", "haiku-5.5")).toEqual({ effort: "medium", fast: false });
    setModelPreference("claude", "claude-haiku-5-5", { effort: "high", fast: true });
    expect(resolveModelConfiguration("claude", "claude-haiku-5-5")).toEqual({ effort: "high", fast: false });
    // Persisted preference keys deliberately distinguish aliases from IDs.
    expect(resolveModelConfiguration("claude", "haiku-5.5")).toEqual({ effort: "medium", fast: false });
    setModelPreference("claude", "haiku-5.5", { effort: "low" });
    expect(resolveModelConfiguration("claude", "haiku-5.5")).toEqual({ effort: "low", fast: false });
    expect(resolveModelConfiguration("claude", "claude-haiku-5-5")).toEqual({ effort: "high", fast: false });
    expect(resolveModelConfiguration("claude", "haiku")).toEqual({ effort: "high", fast: false });
  });

  it("keeps a saved Codex Ultrafast before discovery, then follows the advertised tiers", () => {
    setModelPreference("codex", "gpt-6.2-sol", { effort: "high", speed: "ultrafast" });
    expect(resolveModelConfiguration("codex", "gpt-6.2-sol", null)).toEqual({ effort: "high", fast: true, speed: "ultrafast" });
    const fastOnly = { _meta: { models: [{ value: "gpt-6.2-sol", label: "Sol", supportsFast: true, supportsUltrafast: false }] } } as never;
    expect(resolveModelConfiguration("codex", "gpt-6.2-sol", fastOnly)).toEqual({ effort: "high", fast: true, speed: "fast" });
  });

  it("does not invent a Haiku effort control when the exact live runtime says none", () => {
    const initialize = { _meta: { models: [{ value: "claude-haiku-5-5", label: "Haiku", effortLevels: [], supportsFast: false }] } } as never;
    expect(resolveModelConfiguration("claude", "claude-haiku-5-5", initialize)).toEqual({ effort: "high", fast: false });
  });

  it("isolates settings by exact agent family and model across A -> B -> A", () => {
    setModelPreference("codex", "gpt-6.2-sol", {
      effort: "max",
      fast: true,
    });
    setModelPreference("codex", "gpt-6.2-astra", {
      effort: "medium",
      fast: false,
    });
    setModelPreference("claude", "claude-opus-5[1m]", {
      effort: "ultracode",
      fast: true,
    });
    setModelPreference("cursor", "grok-4.5", {
      effort: "low",
      fast: true,
    });

    expect(resolveModelConfiguration("codex", "gpt-6.2-sol", null)).toEqual({
      effort: "max",
      fast: true,
    });
    expect(resolveModelConfiguration("codex", "gpt-6.2-astra", null)).toEqual({
      effort: "medium",
      fast: false,
    });
    expect(
      resolveModelConfiguration("claude", "claude-opus-5[1m]", null),
    ).toEqual({
      effort: "ultracode",
      fast: true,
    });
    expect(resolveModelConfiguration("cursor", "grok-4.5", null)).toEqual({
      effort: "low",
      fast: true,
    });
  });

  it("resolves a legacy null model to the effective default, not catalog row zero", () => {
    setFavoriteModel("claude", "claude-opus-5[1m]");
    setModelPreference("claude", null, { effort: "max", fast: true });

    expect(getModelPreference("claude", "claude-opus-5[1m]")).toEqual({
      effort: "max",
      fast: true,
    });
    expect(getModelPreference("claude", "claude-fable-5[1m]")).toBeNull();
    expect(resolveModelConfiguration("claude", null, null)).toEqual({
      effort: "max",
      fast: true,
    });
  });

  it("clamps corrupt or retired capabilities without leaking them to another model", () => {
    replaceModelPreferences([
      {
        agent: "claude",
        model: "claude-haiku-4-5",
        effort: "ultracode",
        fast: true,
      },
      {
        agent: "codex",
        model: "gpt-5.6-luna",
        effort: "not-real",
        fast: "yes",
      },
      { agent: "codex", model: "no-op-record" },
      { agent: "codex", model: "gpt-6.2-sol", effort: "max", fast: true },
    ]);

    expect(
      resolveModelConfiguration("claude", "claude-haiku-4-5", null),
    ).toEqual({
      effort: "high",
      fast: false,
    });
    expect(resolveModelConfiguration("codex", "gpt-5.6-luna", null)).toEqual({
      effort: "high",
      fast: false,
    });
    expect(resolveModelConfiguration("codex", "gpt-6.2-sol", null)).toEqual({
      effort: "max",
      fast: true,
    });
    expect(getModelPreference("codex", "no-op-record")).toBeNull();
  });

  it("round-trips a bounded, deduplicated settings payload", () => {
    const records = Array.from(
      { length: MAX_MODEL_PREFERENCES + 12 },
      (_, index) => ({
        agent: "codex",
        model: `future-model-${index}`,
        effort: index % 2 === 0 ? "high" : "medium",
        fast: index % 3 === 0,
      }),
    );
    records.push({
      agent: "codex",
      model: `future-model-${MAX_MODEL_PREFERENCES + 11}`,
      effort: "max",
      fast: true,
    });
    replaceModelPreferences(records);

    const serialized = serializeModelPreferences();
    expect(serialized).toHaveLength(MAX_MODEL_PREFERENCES);
    expect(
      getModelPreference("codex", `future-model-${MAX_MODEL_PREFERENCES + 11}`),
    ).toEqual({
      effort: "max",
      fast: true,
    });
  });

  it("remembers a Cursor model's Context size and sends only an advertised one", () => {
    type Initialize = Parameters<typeof modelsForAgent>[1];
    const sized = (values: string[]) => ({ protocolVersion: 1, _meta: { models: [{ value: "grok-4.7", label: "Grok 4.7",
      parameters: [{ id: "context", values: values.map(value => ({ value })) }],
      variants: [{ label: "Default", isDefault: true, parameters: [{ id: "context", value: "large" }] }] }] } }) as unknown as Initialize;
    const initialize = sized(["medium", "large"]);
    setModelPreference("cursor", "grok-4.7", { effort: "high", fast: false });
    expect(getModelPreference("cursor", "grok-4.7", initialize)?.context).toBeUndefined();
    expect(envForChatSettings({ agentId: "cursor", model: "grok-4.7", effort: "high", initialize }).ZEROS_MODEL_CONTEXT).toBeUndefined();

    setModelPreference("cursor", "grok-4.7", { context: "medium" }, initialize);
    expect(rememberedModelContext("cursor", "grok-4.7", initialize)).toBe("medium");
    // The other settings survive a Context-only edit.
    expect(getModelPreference("cursor", "grok-4.7", initialize)).toEqual(expect.objectContaining({ effort: "high", fast: false, context: "medium" }));
    expect(envForChatSettings({ agentId: "cursor", model: "grok-4.7", effort: "high", initialize }).ZEROS_MODEL_CONTEXT).toBe("medium");
    // A size the account no longer advertises is not sent; the model's default applies.
    expect(envForChatSettings({ agentId: "cursor", model: "grok-4.7", effort: "high", initialize: sized(["large", "max"]) }).ZEROS_MODEL_CONTEXT).toBeUndefined();
  });
});

