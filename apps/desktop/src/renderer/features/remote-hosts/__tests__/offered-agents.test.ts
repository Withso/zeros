import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteAgentModel, RemoteAgentRow } from "@zeros/protocol/remote-agents";
import { HOST_SESSION_PROVIDERS } from "../../../../engine/host/operation-params";
import { catalogModels } from "../../../../engine/host/catalog-models";
import { hostModes } from "../../../../engine/host/session-modes";
import { coerceModeIdForModel, modelsForAgent, permissionMenuItems, resolveModelOption } from "../../agent/model-catalog";
import { getModelPreference, setModelPreference } from "../../agent/model-preferences";
import { agentNeedsHelp, agentReason, configuredModel, currentRemoteMode, noAgentReady, offeredAgents, offeredCatalog, pickedModel, sentChoice, shownModel, shownModes, signInFirst, uncheckedAgents, waitsForAgent } from "../offered-agents";

const OPUS = { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high", "xhigh"], speeds: ["fast"] } satisfies RemoteAgentModel;
const agent = (provider: RemoteAgentRow["provider"], ...models: RemoteAgentModel[]): RemoteAgentRow =>
  ({ provider, installed: null, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-in", allowed: true, unavailable: [], models });
const claude = agent("claude", OPUS, { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" }), none = { modeId: null, modelId: null };

beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); }, removeItem: (key: string) => { saved.delete(key); } });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("keeps Cursor's default beside the computer's choices and shows the model that took over", () => {
  const initial = agent("cursor", ...catalogModels("cursor", null));
  const confirmed = agent("cursor", { id: "composer-2.5", name: "Composer 2.5" });
  const menu = (row: RemoteAgentRow) => offeredAgents([row])[0]!.models.map(model => model.label);
  expect(menu(initial)).toEqual(["Default model", "Auto", "Grok 4.7", "Grok 4.6", "Composer 2.5"]);
  expect(menu(confirmed)).toEqual(["Default model", "Composer 2.5"]);
  expect(menu(agent("cursor"))).toEqual(["Default model"]);
  expect(shownModel(confirmed, { modeId: null, modelId: "composer-2.5" }).model).toBe("composer-2.5");
});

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

const HAIKU = "claude-haiku-4-5", withModes = (provider: RemoteAgentRow["provider"], free = true): RemoteAgentRow => ({ ...agent(provider), permissionModes: hostModes(provider, free).map(({ id, name }) => ({ id, name })) });

it.each(HOST_SESSION_PROVIDERS)("shows a computer's modes as Local shows them, for every model: %s", provider => {
  for (const [free, model] of [[true, null], [true, HAIKU], [true, "claude-sonnet-5"], [false, null], [false, HAIKU]] as const) {
    const there = withModes(provider, free), offers = there.permissionModes!.map(mode => mode.id), local = permissionMenuItems(provider, model).map(item => item.modeId), all = permissionMenuItems(provider).map(item => item.modeId);
    const shown = shownModes(there, model).map(mode => mode.id);
    // Side by side: what both know, in one order.
    expect(shown.filter(id => local.includes(id))).toEqual(local.filter(id => offers.includes(id)));
    // What Local leaves out for this model is left out. What only a computer has stays, and where it is.
    expect(offers.filter(id => !shown.includes(id))).toEqual(offers.filter(id => all.includes(id) && !local.includes(id)));
    for (const id of offers.filter(id => !all.includes(id))) expect(shown.indexOf(id)).toBe(offers.indexOf(id));
  }
});

it("names what differs, so that a change there is seen", () => {
  const ids = (provider: RemoteAgentRow["provider"], model: string | null = null) => shownModes(withModes(provider), model).map(mode => mode.id);
  expect([ids("claude"), ids("claude", HAIKU), ids("codex"), ids("opencode"), ids("antigravity"), ids("cursor")]).toEqual([
    ["default", "accept-edits", "plan", "auto", "bypass"], ["default", "accept-edits", "plan", "bypass"], ["ask", "auto-edit", "full-access"], ["build", "plan", "bypass"], ["default", "bypass"], ["ask", "plan", "auto", "agent"],
  ]);
  expect(shownModes(agent("claude"), null)).toEqual([]);
});

it("shows a chat on Auto with Haiku in Accept Edits, as Local does, and keeps its Auto for the next model", () => {
  const claude = withModes("claude"), on = (modeId: string | null, modelId: string | null, row = claude) => currentRemoteMode(row, { modeId, modelId });
  expect([on("auto", HAIKU), on("auto", "claude-sonnet-5"), on("auto", null), on("plan", HAIKU)]).toEqual(["accept-edits", "auto", "auto", "plan"]);
  expect(on("auto", HAIKU)).toBe(coerceModeIdForModel("claude", HAIKU, "auto"));
  // Nobody chose one: the first that the computer offers, which isn't always Local's first.
  expect([on(null, null), on(null, null, withModes("cursor")), on(null, null, agent("claude"))]).toEqual(["default", "ask", null]);
  // One that only a computer has, or that is gone there, stays what it is.
  expect([on("bypass", null, withModes("opencode")), on("ask", null, withModes("cursor")), on("auto", HAIKU, withModes("claude", false)), on("full-access", null, withModes("codex", false))]).toEqual(["bypass", "ask", "auto", "full-access"]);
});

it("says whose sign-in a message needs, and only while that is what it needs", () => {
  const out = (provider: RemoteAgentRow["provider"]): RemoteAgentRow => ({ ...agent(provider), signIn: "signed-out", unavailable: ["signed-out"] });
  expect((["claude", "codex", "opencode"] as const).map(provider => signInFirst(out(provider), "studio-linux")))
    .toEqual(["Sign Claude in on studio-linux first.", "Sign Codex in on studio-linux first.", "Sign OpenCode in on studio-linux first."]);
  expect([claude, { ...out("claude"), allowed: false }, { ...out("claude"), unavailable: ["unverified"] as const }, { ...out("claude"), runtime: null, unavailable: ["not-installed"] as const, coming: {} }]
    .map(row => signInFirst(row as RemoteAgentRow, "studio-linux"))).toEqual([undefined, undefined, undefined, undefined]);
});

it("offers an agent whose program comes with the first message, and says what a message waits for", () => {
  const absent = (coming?: RemoteAgentRow["coming"]): RemoteAgentRow => ({ provider: "claude", installed: null, runtime: null, signIn: "unavailable", allowed: true, unavailable: ["not-installed"], ...(coming && { coming }) });
  const says = (row: RemoteAgentRow) => [agentReason(row), waitsForAgent(row, "studio-linux")];
  // Settings is offered only where somebody has to do something.
  expect([absent({}), absent({ failed: "no-space" }), absent({ failed: "cancelled" }), absent({ failed: "not-started" })].map(agentNeedsHelp)).toEqual([false, true, true, true]);
  expect(says(absent({}))).toEqual([undefined, "Starts when Claude is ready on studio-linux."]);
  expect(says(absent({ failed: "no-space" }))).toEqual([undefined, "Starts when Claude is ready on studio-linux. There isn’t enough space there now."]);
  expect(says(absent({ failed: "download-failed" }))).toEqual([undefined, "Starts when Claude is ready on studio-linux. The download failed and is tried again."]);
  expect(says(absent({ failed: "failed" }))).toEqual([undefined, "Claude couldn’t be installed on studio-linux."]);
  // Another message has it brought after all.
  expect(says(absent({ failed: "cancelled" }))).toEqual([undefined, "Claude’s installation on studio-linux was cancelled."]);
  // It doesn't run there, so nothing would change by waiting.
  expect(says(absent({ failed: "not-started" }))).toEqual(["Not available there", "Claude couldn’t be installed on studio-linux."]);
  expect(says({ ...absent({}), allowed: false })[0]).toBe("Not allowed there");
  // One from before says nothing about it, and there somebody has to install it.
  expect(says(absent())).toEqual(["Not installed there", undefined]);
  expect(noAgentReady([absent()], "studio-linux", true)).toBe("Install an agent on studio-linux first.");
  // It came, and nobody is signed in to it.
  expect(says({ ...claude, signIn: "signed-out", unavailable: ["signed-out"] })).toEqual(["Not signed in there", "Starts when Claude is signed in on studio-linux."]);
  expect(says(claude)).toEqual([undefined, undefined]);
});

it("says that an agent couldn't be checked, never that somebody has to sign in again or install it", () => {
  const unchecked = { ...claude, signIn: "unverified", unavailable: ["unverified"] } satisfies RemoteAgentRow, codex = { ...agent("codex"), signIn: "unverified", unavailable: ["unverified"] } satisfies RemoteAgentRow;
  const missing = { ...agent("cursor"), runtime: null, signIn: "unavailable", unavailable: ["not-installed"] } satisfies RemoteAgentRow, out = { ...agent("opencode"), signIn: "signed-out", unavailable: ["signed-out"] } satisfies RemoteAgentRow;
  expect([agentReason(unchecked), waitsForAgent(unchecked, "studio-linux"), agentNeedsHelp(unchecked)]).toEqual(["Couldn’t be checked there", "Couldn’t check Claude on studio-linux.", true]);
  // Its version was read and its settings weren't: that is no missing sign-in either.
  expect(agentReason({ ...claude, unavailable: ["unverified"] })).toBe("Couldn’t be checked there");
  // Nobody may use it there, or it doesn't run there: looking again changes nothing.
  expect([agentReason({ ...unchecked, allowed: false }), agentReason({ ...unchecked, unavailable: ["unsupported-platform", "unverified"] })]).toEqual(["Not allowed there", "Not available there"]);
  for (const manages of [true, false]) expect([[missing, out, unchecked], [unchecked, codex]].map(rows => noAgentReady(rows, "studio-linux", manages))).toEqual(["Couldn’t check Claude on studio-linux.", "Couldn’t check the agents on studio-linux."]);
  expect([uncheckedAgents([missing, out, unchecked]), uncheckedAgents([missing, out])]).toEqual([[unchecked], []]);
  expect(noAgentReady([missing, out], "studio-linux", true)).toBe("Sign in an agent on studio-linux first.");
});
