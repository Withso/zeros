import { useCallback, useEffect, useSyncExternalStore } from "react";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import { chatSpeed, type ChatSpeed } from "@zeros/protocol/codex-service-tiers";
import type { RemoteAgentModel, RemoteAgentRow, RemoteAgentsList } from "@zeros/protocol/remote-agents";
import type { InitializeResponse } from "../../platform/bridge/agent-events";
import type { RemoteChatChoice, SentChoice } from "../../platform/bridge/remote-chat-queues";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import type { ChatEffort } from "../../state/store";
import type { OfferedAgent } from "../agent/agent-model-menu";
import { catalogModelId, effectiveEffort, effectiveModelSpeed, EFFORT_LABELS, type ModelOption, resolveModelOption } from "../agent/model-catalog";
import { type ModelConfiguration, resolveModelConfiguration, useModelPreferencesVersion } from "../agent/model-preferences";
import { modelForNewChat } from "../agent/new-chat-defaults";
import { useFavoritesVersion } from "../agent/model-favorites";
import { DEFAULT_MODEL } from "./remote-chat-words";
import { coerceModeIdForModel, permissionMenuItems } from "../agent/model-catalog";

/** What the shared model menu and permission button are given for a chat on another computer. */

const NOTHING = () => {};
const NOT_INSTALLED = "Not installed there", NOT_SIGNED_IN = "Not signed in there", NOT_CHECKED = "Couldn’t be checked there";

/** The agents of a computer. Undefined: not known, or not asked for. */
export function useRemoteAgents(hostId: string | null): RemoteAgentsList | undefined {
  const lists = activeRemoteHostBridge()?.agentLists;
  return useSyncExternalStore(
    useCallback(listener => hostId && lists ? lists.subscribe(hostId, listener) : NOTHING, [hostId, lists]),
    () => hostId ? lists?.view(hostId) : undefined, () => undefined,
  );
}

/** What it said last can be over, as a full disk or a missing sign-in. So it's asked whenever somebody comes to `shown`, or back to the window. */
export function useAgentsAskedAgain(hostId: string, shown: boolean): void {
  const lists = activeRemoteHostBridge()?.agentLists;
  useEffect(() => {
    if (!shown || !lists) return;
    const ask = () => void lists.refresh(hostId);
    ask();
    window.addEventListener("focus", ask);
    return () => window.removeEventListener("focus", ask);
  }, [hostId, lists, shown]);
}

/** Its program isn't there, and that computer brings it for the first message. */
export const agentComes = ({ coming }: Pick<RemoteAgentRow, "coming">): boolean => !!coming && coming.failed !== "not-started";

/** Why an agent can't take a message there now. Undefined: it can. */
export function agentReason(row: RemoteAgentRow): string | undefined {
  const { allowed, runtime, signIn, unavailable, coming } = row;
  if (!allowed || unavailable.includes("not-allowed")) return "Not allowed there";
  if (agentComes(row)) return undefined;
  if (coming || unavailable.includes("unsupported-platform")) return "Not available there";
  if (unavailable.includes("unverified")) return NOT_CHECKED;
  if (unavailable.includes("not-installed") || !runtime) return NOT_INSTALLED;
  if (signIn !== "signed-in" && signIn !== "configured") return NOT_SIGNED_IN;
  return runtime.supported && !unavailable.length ? undefined : "Not available there";
}

/** What a message that waits there needs of its agent. Undefined: nothing. */
export function waitsForAgent(row: RemoteAgentRow, host: string): string | undefined {
  const { name } = AGENT_PROVIDERS[row.provider], failed = row.coming?.failed;
  if (failed === "cancelled") return `${name}’s installation on ${host} was cancelled.`;
  if (failed === "not-started" || failed === "failed") return `${name} couldn’t be installed on ${host}.`;
  if (row.coming) return `Starts when ${name} is ready on ${host}.${failed === "no-space" ? " There isn’t enough space there now." : failed ? " The download failed and is tried again." : ""}`;
  const reason = agentReason(row);
  return reason === NOT_CHECKED ? `Couldn’t check ${name} on ${host}.` : reason === NOT_SIGNED_IN ? `Starts when ${name} is signed in on ${host}.` : undefined;
}

/** What a message that came back needs before it can go. Undefined: it isn't a sign-in. */
export const signInFirst = (row: RemoteAgentRow, host: string): string | undefined =>
  agentReason(row) === NOT_SIGNED_IN ? `Sign ${AGENT_PROVIDERS[row.provider].name} in on ${host} first.` : undefined;

/** Those it couldn't look at: a full disk is enough for that. Nobody has to sign them in again. */
export const uncheckedAgents = (agents: readonly RemoteAgentRow[]): RemoteAgentRow[] => agents.filter(row => agentReason(row) === NOT_CHECKED);

/** Whether somebody has to do something about it there. Otherwise it starts by itself. */
export const agentNeedsHelp = (row: RemoteAgentRow): boolean => row.coming ? !!row.coming.failed : [NOT_SIGNED_IN, NOT_CHECKED].includes(agentReason(row)!);

/** None of them can start there: what would change it, and who can do that. `manages`: this person may install one there and sign it in. */
export function noAgentReady(agents: readonly RemoteAgentRow[], name: string, manages: boolean): string {
  const [unchecked, ...others] = uncheckedAgents(agents);
  if (unchecked) return `Couldn’t check ${others.length ? "the agents" : AGENT_PROVIDERS[unchecked.provider].name} on ${name}.`;
  const reasons = agents.map(agentReason), signIn = reasons.includes(NOT_SIGNED_IN);
  if (!signIn && !reasons.includes(NOT_INSTALLED)) return `No agent can start on ${name} now.`;
  return manages ? `${signIn ? "Sign in" : "Install"} an agent on ${name} first.` : `No agent is ready on ${name}. Ask its administrator.`;
}

/** What this app offers for an agent on this Mac: `order` for that model, and what it leaves out because the model lacks it. */
function modesHere(provider: string, modelId: string | null) {
  const ids = (model: string | null) => permissionMenuItems(provider, model).map(({ modeId }) => modeId), order = ids(modelId);
  return { order, lacks: new Set(ids(null).filter(id => !order.includes(id))) };
}

/** A computer's modes as they are shown here: those that both know in this app's order, the others where the computer has them. */
export function shownModes({ provider, permissionModes = [] }: RemoteAgentRow, modelId: string | null) {
  const { order, lacks } = modesHere(provider, modelId), offered = permissionModes.filter(({ id }) => !lacks.has(id));
  const known = offered.filter(({ id }) => order.includes(id)).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return offered.map(mode => order.includes(mode.id) ? known.shift()! : mode);
}

/** A host runs a chat nobody chose a mode for in the first one it offers. One that the model lacks shows as what it is then; the chat keeps it for the next model. */
export function currentRemoteMode(agent: RemoteAgentRow, { modeId, modelId }: RemoteChatChoice): string | null {
  const { provider, permissionModes } = agent, mode = modeId ?? permissionModes?.[0]?.id ?? null;
  if (!mode || !modesHere(provider, modelId).lacks.has(mode)) return mode;
  const near = coerceModeIdForModel(provider, modelId, mode);
  return permissionModes?.some(({ id }) => id === near) ? near : mode;
}

const isEffort = (name: string): name is ChatEffort => Object.hasOwn(EFFORT_LABELS, name);
/** Nobody knows which model that is, so there is nothing to set for it. */
const DEFAULT: ModelOption = { value: "", label: DEFAULT_MODEL, effortLevels: [], supportsFast: false };

function optionOf(provider: string, { id, name, efforts, speeds }: RemoteAgentModel): ModelOption {
  const defaultEffort = resolveModelOption(provider, catalogModelId(provider, id), null)?.defaultEffort;
  return {
    value: id, label: name, effortLevels: (efforts ?? []).filter(isEffort), supportsFast: !!speeds?.includes("fast"), supportsUltrafast: !!speeds?.includes("ultrafast"),
    ...(defaultEffort && { defaultEffort }),
  };
}

/** A computer's agents and models for the model menu. */
export const offeredAgents = (rows: readonly RemoteAgentRow[]): OfferedAgent[] => rows.map(row => ({
  id: row.provider, name: AGENT_PROVIDERS[row.provider].name, reason: agentReason(row),
  models: [DEFAULT, ...(row.models ?? []).map(model => optionOf(row.provider, model))],
}));

/** The models an agent has there, as the catalog the shared parts read. */
export const offeredCatalog = (models: readonly ModelOption[]): InitializeResponse => ({ protocolVersion: 1, _meta: { models: [...models], modelsElsewhere: true } });

const listed = (agent: RemoteAgentRow, modelId: string | null) => agent.models?.find(model => model.id === modelId);
/** An older computer takes neither, and lists neither. */
const settable = (model: RemoteAgentModel | undefined): model is RemoteAgentModel => !!model?.efforts || !!model?.speeds;

export interface ShownModel { model: string; /** Null: as its agent starts it. */ effort: ChatEffort | null; fast: boolean; speed: ChatSpeed }
/** What the chat's next message runs with there, as the model button shows it. */
export function shownModel(agent: RemoteAgentRow, { modelId, effort, speed }: RemoteChatChoice): ShownModel {
  const model = modelId === null ? undefined : listed(agent, modelId);
  if (!model) return { model: modelId ?? "", effort: null, fast: false, speed: "off" };
  const { provider } = agent, option = optionOf(provider, model), catalog = offeredCatalog([option]);
  // Claude runs the highest one below. Any other agent starts the model as it does without one.
  const near = effort && isEffort(effort) ? effectiveEffort(provider, model.id, effort, catalog) : null;
  const runs = near === effort || provider === "claude" ? near : null, fast = effectiveModelSpeed(provider, model.id, catalog, speed);
  return { model: model.id, effort: option.effortLevels!.length ? runs : null, fast: fast !== "off", speed: fast };
}

export type ModelChange = Omit<SentChoice, "modeId">;
/** A model picked there comes with the effort and speed this person last had it with, as in a chat here. */
export function pickedModel(agent: RemoteAgentRow, modelId: string | null): ModelChange {
  const model = modelId === null ? undefined : listed(agent, modelId);
  if (!settable(model)) return { modelId };
  const { provider } = agent, option = optionOf(provider, model);
  const { effort, fast, speed } = resolveModelConfiguration(provider, catalogModelId(provider, model.id), offeredCatalog([option]));
  return { modelId, effort: option.effortLevels!.length ? effort : null, speed: chatSpeed(speed, fast) };
}

/** The model that this person's new chats with that agent begin with, as in a chat here, where the computer has it. */
export function ownModel(agent: RemoteAgentRow): ModelChange {
  const { provider, models } = agent, own = modelForNewChat(provider);
  return pickedModel(agent, (own && models?.find(({ id }) => catalogModelId(provider, id) === catalogModelId(provider, own))?.id) || null);
}

/** Changes with what `ownModel` gives. */
export const useOwnModels = () => `${useFavoritesVersion()} ${useModelPreferencesVersion()}`;

/** Another effort or speed for the model a chat has there. */
export const configuredModel = ({ modelId, effort, speed }: RemoteChatChoice, changed: Partial<ModelConfiguration>): ModelChange => ({
  modelId, effort: changed.effort ?? effort ?? null, speed: changed.speed ?? (changed.fast === undefined ? speed ?? "off" : chatSpeed(undefined, changed.fast)),
});

/** The choice as a message carries it. Its computer fills in what isn't said from the chat, so what is off is said too. */
export function sentChoice(agent: RemoteAgentRow | null, choice: RemoteChatChoice): SentChoice {
  const model = choice.modelId === null || !agent ? undefined : listed(agent, choice.modelId);
  return settable(model) ? { ...choice, effort: choice.effort ?? null, speed: choice.speed ?? "off" } : choice;
}
