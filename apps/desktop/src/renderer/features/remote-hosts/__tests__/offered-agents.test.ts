import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteAgentModel, RemoteAgentRow } from "@zeros/protocol/remote-agents";
import { modelsForAgent, resolveModelOption } from "../../agent/model-catalog";
import { getModelPreference, setModelPreference } from "../../agent/model-preferences";
import { configuredModel, offeredAgents, offeredCatalog, pickedModel, sentChoice, shownModel } from "../offered-agents";

const OPUS = { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high", "xhigh"], speeds: ["fast"] } satisfies RemoteAgentModel;
const agent = (provider: RemoteAgentRow["provider"], ...models: RemoteAgentModel[]): RemoteAgentRow =>
  ({ provider, installed: null, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-in", allowed: true, unavailable: [], models });
const claude = agent("claude", OPUS, { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" }), none = { modeId: null, modelId: null };

beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); }, removeItem: (key: string) => { saved.delete(key); } });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("gives the menu what the computer lists, and nothing of this app's own catalog", () => {
  const [offered] = offeredAgents([claude]);
  expect(offered).toMatchObject({ id: "claude", name: "Claude", reason: undefined });
  expect(offered!.models.map(({ value, effortLevels, supportsFast }) => [value, effortLevels, supportsFast])).toEqual([
    ["", [], false], ["claude-opus-5-5", ["low", "medium", "high", "xhigh"], true], ["claude-haiku-4-5", [], false],
  ]);
  const catalog = offeredCatalog(offered!.models);
  expect(modelsForAgent("claude", catalog).map(model => model.label)).toEqual(["Default model", "Claude Opus 5.5", "Claude Haiku 4.5"]);
  // This app takes "haiku" for that model, and no model for the person's favorite. What a computer takes them for isn't known here.
  expect(["claude-opus-5-5[1m]", "haiku", "", null].map(model => resolveModelOption("claude", model, catalog)?.label)).toEqual(["Claude Opus 5.5", undefined, "Default model", undefined]);
  // A later computer may name one that this app has no word for.
  expect(offeredAgents([agent("codex", { id: "gpt", name: "GPT", efforts: ["low", "beyond"], speeds: ["ultrafast"] })])[0]!.models[1]).toMatchObject({ effortLevels: ["low"], supportsFast: false, supportsUltrafast: true });
});

it("picks a model with the effort and speed this person last had it with here", () => {
  // This app saves it under its own name for that model.
  setModelPreference("claude", "claude-opus-5-5[1m]", { effort: "low", fast: true });
  expect(pickedModel(claude, "claude-opus-5-5")).toEqual({ modelId: "claude-opus-5-5", effort: "low", speed: "fast" });
  // The computer has no higher one: Claude takes the next below, as here.
  setModelPreference("claude", "claude-opus-5-5[1m]", { effort: "max", fast: false });
  expect(pickedModel(claude, "claude-opus-5-5")).toEqual({ modelId: "claude-opus-5-5", effort: "xhigh", speed: "off" });
  expect(getModelPreference("claude", "claude-opus-5-5[1m]")?.effort).toBe("max");
  // One with nothing to set, and the agent's own, are told of nothing.
  expect([pickedModel(claude, "claude-haiku-4-5"), pickedModel(claude, null)]).toEqual([{ modelId: "claude-haiku-4-5" }, { modelId: null }]);
  // Never used here: as a chat here would begin with it.
  const sol = agent("codex", { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", efforts: ["low", "high", "max"], speeds: ["fast", "ultrafast"] });
  expect(pickedModel(sol, "gpt-6.1-sol")).toEqual({ modelId: "gpt-6.1-sol", effort: "max", speed: "off" });
});

it("shows what the next message runs with there, and nothing that nobody knows", () => {
  expect(shownModel(claude, none)).toEqual({ model: "", effort: null, fast: false, speed: "off" });
  const opus = { modeId: null, modelId: "claude-opus-5-5" };
  // Chosen by an earlier app, or by an agent: it runs as Claude starts it, and the computer doesn't say how.
  expect(shownModel(claude, opus)).toEqual({ model: "claude-opus-5-5", effort: null, fast: false, speed: "off" });
  expect(shownModel(claude, { ...opus, effort: "max", speed: "ultrafast" })).toEqual({ model: "claude-opus-5-5", effort: "xhigh", fast: true, speed: "fast" });
  // Codex starts a model without one it doesn't have.
  const luna = agent("codex", { id: "luna", name: "Luna", efforts: ["low", "high"] });
  expect(shownModel(luna, { modeId: null, modelId: "luna", effort: "max", speed: "fast" })).toEqual({ model: "luna", effort: null, fast: false, speed: "off" });
  expect(shownModel(claude, { modeId: null, modelId: "gone", effort: "high" })).toEqual({ model: "gone", effort: null, fast: false, speed: "off" });
});

it("changes one setting and leaves the other, also one that nobody knows", () => {
  const opus = { modeId: "plan", modelId: "claude-opus-5-5" };
  expect(configuredModel({ ...opus, effort: "low", speed: "fast" }, { effort: "high" })).toEqual({ modelId: "claude-opus-5-5", effort: "high", speed: "fast" });
  expect(configuredModel(opus, { speed: "fast" })).toEqual({ modelId: "claude-opus-5-5", effort: null, speed: "fast" });
  expect(configuredModel({ ...opus, speed: "fast" }, { fast: false, speed: "off" })).toEqual({ modelId: "claude-opus-5-5", effort: null, speed: "off" });
});

it("tells a message's computer what is off, and an earlier computer nothing new", () => {
  const opus = { modeId: "plan", modelId: "claude-opus-5-5" };
  expect(sentChoice(claude, opus)).toEqual({ ...opus, effort: null, speed: "off" });
  expect(sentChoice(claude, { ...opus, effort: "low", speed: "fast" })).toEqual({ ...opus, effort: "low", speed: "fast" });
  expect(sentChoice(agent("claude", { id: OPUS.id, name: OPUS.name }), opus)).toBe(opus);
  expect([sentChoice(claude, none), sentChoice(null, opus)]).toEqual([none, opus]);
});
