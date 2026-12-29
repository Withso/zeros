// Pure presentation rules for Bots: which Bots each surface lists, the one
// live activity line, the pending-sends card and the model choices. Kept free
// of React so the rules stay testable and shared by every surface.

import type {
  BotActivity,
  BotChoice,
  BotHistory,
  BotLifecycle,
  BotMessage,
  BotModel,
  BotOptions,
  BotQueueItem,
  BotResult,
  BotSummary,
} from "../../platform/cloud-bots";
import { cloudFailureMessage, type CloudProviderFailure } from "@zeros/protocol/cloud-v2-relay";
import { ControlPlaneError, type Me } from "../team/control-plane";
import type { TurnFailure } from "../agent/turn-failure";
import { formatCompactAge } from "../agent/format-age";
import type { ChatEffort } from "../../state/store";
import { displayModelLabel, effortLabel, resolveModelOption } from "../agent/model-catalog";
import type { Channel } from "../../config/release-channel";

/** Alpha and Production offer Bots to engineers who keep the Internal switch on.
 * Dev builds also follow their control plane, whose preview owners hold no staff role. */
export const botsOffered = (channel: Channel, internalUser: boolean, internalActive: boolean) =>
  internalActive || (channel === "dev" && !internalUser);

export type BotsTab = "personal" | "archived";

/** The sidebar lists active and paused Bots only; archived ones live in All Bots. */
export function sidebarBots(bots: readonly BotSummary[]): BotSummary[] {
  return bots.filter((bot) => bot.lifecycle !== "archived");
}

/** The Bot the page shows: a remembered or chosen one that is still listed,
 * else the first active Bot. */
export function selectedBot(bots: readonly BotSummary[] | null | undefined, selected: string | null): BotSummary | null {
  return bots?.find((bot) => bot.id === selected) ?? bots?.find((bot) => bot.lifecycle !== "archived") ?? null;
}

/** The Bot in the main area; null in All Bots and where there is none to show. */
export function shownBot(
  bots: readonly BotSummary[] | null | undefined,
  nav: { selected: string | null; view: "bot" | "all" },
): BotSummary | null {
  return nav.view === "all" ? null : selectedBot(bots, nav.selected);
}

export function directoryBots(bots: readonly BotSummary[], tab: BotsTab, query: string): BotSummary[] {
  const needle = query.trim().toLocaleLowerCase();
  return bots.filter((bot) =>
    (tab === "archived") === (bot.lifecycle === "archived") &&
    (!needle || bot.name.toLocaleLowerCase().includes(needle)));
}

export function botIsBusy(activity: BotActivity): boolean {
  return activity === "waking" || activity === "working";
}

/** A closed conversation can occur with or without Pro. Until history
 * confirms the current state, use the account for actions like New Bot. */
export function proEnded(history: BotHistory | null | undefined, needsPro: boolean): boolean {
  return history ? !!history.proRequired : needsPro;
}

/** The service says that the machine didn't come up for the newest message. */
export function wakeFailed(state: { failureReason?: string | null } | null | undefined): boolean {
  return state?.failureReason === "wake_failed";
}

/** All Bots tile metadata: only the time; a Bot that was never used counts from when it was made. */
export function lastActiveLabel(bot: Pick<BotSummary, "updatedAt">, now = Date.now()): string {
  const at = Date.parse(bot.updatedAt);
  const age = formatCompactAge(at, now);
  // A tile doesn't count seconds.
  return !age || now - at < 60_000 ? "Just now" : `${age} ago`;
}

/** The sidebar row's trailing word: only states the owner must act on. */
export function sidebarWord(bot: Pick<BotSummary, "lifecycle" | "activity" | "failureReason">): { label: string; tone: "fg3" | "red" } | null {
  if (bot.lifecycle === "paused") return { label: "Paused", tone: "fg3" };
  if (bot.activity === "failed") return { label: wakeFailed(bot) ? "Wake failed" : "Needs attention", tone: "red" };
  return null;
}

export const ACTIVITY_LABEL: Record<"waking" | "working", string> = {
  waking: "Waking up",
  working: "Working",
};

/** The single live line in the thread: present only while a turn runs. */
export function liveActivity(history: Pick<BotHistory, "activity" | "lifecycle"> & { activityLabel?: string | null }):
  { phase: "waking" | "working"; label: string } | null {
  if (history.lifecycle === "archived") return null;
  if (history.activity !== "waking" && history.activity !== "working") return null;
  const label = history.activity === "working" && history.activityLabel?.trim()
    ? history.activityLabel.trim()
    : ACTIVITY_LABEL[history.activity];
  return { phase: history.activity, label };
}

/** The pending-sends card's one action. Normal completion advances the queue
 * on the service; after Stop or a reply that finished mid-edit the queue waits
 * for an explicit Send, and while paused it offers Resume, which never sends. */
export type QueueAction = "send" | "resume" | null;

export function queueAction(
  queue: readonly BotQueueItem[],
  lifecycle: BotLifecycle,
  activity: BotActivity,
): QueueAction {
  if (queue.length === 0 || lifecycle === "archived") return null;
  if (lifecycle === "paused") return "resume";
  if (botIsBusy(activity)) return null;
  return "send";
}

export function queueCountLabel(count: number): string {
  return `${count} queued message${count === 1 ? "" : "s"}`;
}

/** A pause lets the running request finish first. */
export const pausedLabel = (activity: BotActivity): string => (botIsBusy(activity) ? "Pauses after this request" : "Paused");

/** How a Bot whose machine is lost comes back, as history reports it.
 * Only these offer Recover; an ordinary failed turn does not. */
export type BotRecovery = "replace" | "restart";

export function recoveryOf(history: unknown): BotRecovery | null {
  const value = (history as { recovery?: unknown } | null | undefined)?.recovery;
  return value === "replace" || value === "restart" ? value : null;
}

/** What sits above the composer, in priority order: one surface at a time.
 * A paused Bot and a lost machine refuse new sends, so nothing may cover
 * Resume or Recover: a message a blocker kept joins that card instead. Only an
 * unconfirmed Stop comes before them: until then nobody knows what still runs. */
export type DockKind = "restore" | "stop" | "blocker" | "recovery" | "wake" | "queue" | "paused" | null;

export function dockKind(state: {
  lifecycle: BotLifecycle;
  blocked: boolean;
  recovery: BotRecovery | null;
  /** The machine didn't come up for the newest message. */
  wakeFailed?: boolean;
  /** The owner's Stop took too long. Until it is confirmed nothing may be sent. */
  stopUnconfirmed?: boolean;
  queueLength: number;
}): DockKind {
  if (state.lifecycle === "archived") return "restore";
  if (state.stopUnconfirmed) return "stop";
  if (state.lifecycle === "paused") return state.queueLength > 0 || state.blocked ? "queue" : "paused";
  if (state.wakeFailed && state.recovery !== "replace") return "wake";
  if (state.recovery) return "recovery";
  if (state.blocked) return "blocker";
  if (state.queueLength > 0) return "queue";
  return null;
}

/** With a service that names no message to retry: the newest request ended
 * without an answer on a healthy machine and nothing else is waiting. The
 * owner may send it again, as a new send. */
export function retryableTurn(
  messages: readonly BotMessage[],
  state: { lifecycle: BotLifecycle; activity: BotActivity; queueLength: number; recovery: BotRecovery | null; pending: boolean },
): { messageId: string; text: string } | null {
  if (state.lifecycle !== "active" || botIsBusy(state.activity) || state.queueLength > 0 || state.recovery || state.pending) return null;
  const last = messages[messages.length - 1];
  if (!last || (last.status !== "failed" && last.status !== "interrupted")) return null;
  // A failed or interrupted request is the newest entry, with no reply.
  if (last.role === "user") return last.text.trim() ? { messageId: last.id, text: last.text } : null;
  for (let index = messages.length - 2; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "user") return message.text.trim() ? { messageId: last.id, text: message.text } : null;
  }
  return null;
}

/** A session a Bot started, as the Sessions list shows it: the newest
 * reference wins and each session appears once. */
export interface BotSessionRef extends BotResult {
  kind: "session";
  at: number;
}

export function botSessions(messages: readonly BotMessage[]): BotSessionRef[] {
  const seen = new Map<string, BotSessionRef>();
  for (const message of messages) {
    const at = Date.parse(message.createdAt);
    for (const result of message.results ?? []) {
      if (result.kind !== "session") continue;
      const previous = seen.get(result.id);
      if (!previous || at >= previous.at) seen.set(result.id, { ...result, kind: "session", at });
    }
  }
  return [...seen.values()].sort((a, b) => b.at - a.at);
}

/** Model menu choices: a change keeps what the new model supports and drops
 * the rest (effort to the model's default, then High, then its first level). */
export function fitEffort(model: BotModel | undefined, effort: string | null): string | null {
  const levels = model?.effortLevels ?? [];
  if (levels.length === 0) return null;
  if (effort && levels.includes(effort)) return effort;
  if (model?.defaultEffort && levels.includes(model.defaultEffort)) return model.defaultEffort;
  const high = levels.find((level) => level.toLowerCase() === "high");
  return high ?? levels[0] ?? null;
}

export function fitFast(model: BotModel | undefined, fast: boolean): boolean {
  return fast && model?.supportsFast === true;
}

export type ModelChoice = BotChoice;

export function modelOf(options: BotOptions | undefined, agent: string, model: string): BotModel | undefined {
  return options?.agents.find((entry) => entry.id === agent)?.models.find((entry) => entry.id === model);
}

/** The first valid choice for these options, keeping what the owner already
 * picked when it is still offered. */
export function fitChoice(options: BotOptions, previous: Partial<ModelChoice> = {}): ModelChoice | null {
  const agentEntry = options.agents.find((entry) => entry.id === previous.agent) ?? options.agents[0];
  if (!agentEntry) return null;
  const model = agentEntry.models.find((entry) => entry.id === previous.model)
    ?? agentEntry.models.find((entry) => entry.id === agentEntry.defaultModel)
    ?? agentEntry.models[0];
  if (!model) return null;
  return {
    agent: agentEntry.id,
    model: model.id,
    effort: fitEffort(model, previous.effort ?? null),
    fast: fitFast(model, previous.fast ?? false),
  };
}

// ── The model of the next message ───────────────────────────

export const choiceOf = ({ agent, model, effort, fast }: ModelChoice): ModelChoice => ({ agent, model, effort, fast });

export const sameChoice = (a: ModelChoice | null | undefined, b: ModelChoice | null | undefined): boolean =>
  !!a && !!b && sameModel(a, b) && a.effort === b.effort && a.fast === b.fast;

/** Effort and Fast are settings of one model; only another model is named in the conversation. */
export const sameModel = (a: ModelChoice, b: ModelChoice): boolean => a.agent === b.agent && a.model === b.model;

/** The service holds this message: its model is gone, and Send may give it another one. */
export const lostItsModel = (item: BotQueueItem | undefined): boolean => item?.blockedReason === "model_unavailable";

/** Whether a held message's own model is what it lost: its agent is there without it. When the Bot's own agent is
 * missing, a line on the page says why; no line speaks for another agent. Until the options are read, the service's word stands. */
export function isReallyGone(options: BotOptions | null | undefined, choice: Pick<ModelChoice, "agent" | "model">, own: ModelChoice["agent"] | undefined): boolean {
  if (!options) return true;
  if (modelOf(options, choice.agent, choice.model)) return false;
  return choice.agent !== own || options.agents.some((entry) => entry.id === choice.agent);
}

/** What the next message can go out with: the models of the Bot's own agent, or every agent's where
 * the service can change that too. Null where it can't change, or isn't known to. */
export function changeableOptions(options: BotOptions | undefined, agent: ModelChoice["agent"] | undefined): BotOptions | null {
  if (!options?.modelChange || !agent) return null;
  return options.agentChange ? options : { ...options, agents: options.agents.filter((entry) => entry.id === agent) };
}

/** Whether a request may name its model. Until the options are read, a model
 * in the conversation shows it; an older service gets none. */
export function takesChoice(options: BotOptions | undefined, history: Pick<BotHistory, "messages" | "queue"> | null | undefined): boolean {
  if (options) return !!options.modelChange;
  return [...history?.queue ?? [], ...history?.messages ?? []].some((entry) => entry.choice);
}

export function isOffered(options: BotOptions, choice: ModelChoice): boolean {
  const model = modelOf(options, choice.agent, choice.model);
  return !!model && (choice.effort === null || model.effortLevels.includes(choice.effort)) && (!choice.fast || model.supportsFast);
}

/** The model the writing field shows, and every send from it takes: what the person picked, else that
 * of the last waiting message that isn't held, else the Bot's own. One that is gone gives way to what
 * New Bot would take from the Bot's own agent; null when that agent has none left. */
export function fieldChoice(state: {
  picked: ModelChoice | null;
  queue: readonly BotQueueItem[];
  own: ModelChoice;
  options: BotOptions | null;
}): ModelChoice | null {
  const { options, own } = state;
  const last = [...state.queue].reverse().find((item) => item.choice && !item.blockedReason)?.choice;
  const wanted = state.picked ?? last ?? own;
  if (!options || isOffered(options, wanted)) return wanted;
  const agents = options.agents.filter((entry) => entry.id === own.agent);
  return agents.length ? fitChoice({ agents }, wanted) : null;
}

/** What Send gives a message the service holds: its own model once that is offered again, with an
 * effort and Fast that it has, else the field's. Null when there is none. */
export function heldChoice(options: BotOptions | null, wanted: ModelChoice | null | undefined, field: ModelChoice | null): ModelChoice | null {
  if (!options || !wanted || !modelOf(options, wanted.agent, wanted.model)) return field;
  return isOffered(options, wanted) ? wanted : fitChoice({ agents: options.agents.filter((entry) => entry.id === wanted.agent) }, wanted);
}

/** A model in a card or a line of the conversation: "Opus 5.5". */
export const modelName = (options: BotOptions | undefined, choice: ModelChoice): string =>
  displayModelLabel(choice.agent, modelLabel(options, choice.agent, choice.model));

export function changeAgent(options: BotOptions, choice: ModelChoice, agent: ModelChoice["agent"]): ModelChoice {
  if (agent === choice.agent) return choice;
  return fitChoice(options, { agent, effort: choice.effort, fast: choice.fast }) ?? choice;
}

export function changeModel(options: BotOptions, choice: ModelChoice, model: string): ModelChoice {
  const next = modelOf(options, choice.agent, model);
  if (!next) return choice;
  return { ...choice, model, effort: fitEffort(next, choice.effort), fast: fitFast(next, choice.fast) };
}

export const AGENT_LABEL: Record<ModelChoice["agent"], string> = { claude: "Claude", cursor: "Cursor" };

const BOT_AGENTS = Object.keys(AGENT_LABEL) as ModelChoice["agent"][];
type AgentConnection = { provider: string; connected: boolean };
const isConnected = (connections: readonly AgentConnection[], provider: string) =>
  connections.some((entry) => entry.provider === provider && entry.connected);

const offersAgent = (options: BotOptions, id: ModelChoice["agent"]) => options.agents.some((entry) => entry.id === id);

/** The models were read before a connection came or went: any that a Bot runs on, or only of these agents. */
export function modelsDiffer(options: BotOptions, connections: readonly AgentConnection[], agents: readonly ModelChoice["agent"][] = BOT_AGENTS): boolean {
  return agents.some((id) => isConnected(connections, id) !== offersAgent(options, id));
}

/** Why an agent has no models: its owner disconnected it, or its key ran out. */
export function isDisconnected(options: BotOptions, connections: readonly AgentConnection[], agent: ModelChoice["agent"]): boolean {
  return !offersAgent(options, agent) && !isConnected(connections, agent);
}

/** Why New Bot has no model, from the owner's own connections: none that a Bot
 * runs on. False when one is connected, so the cause is something else. */
export function missingBotAgent(connections: readonly AgentConnection[]): boolean {
  return !BOT_AGENTS.some((id) => isConnected(connections, id));
}

/** A model no longer offered keeps the chat catalog's name, else its stored id. */
export function modelLabel(options: BotOptions | undefined, agent: string, model: string): string {
  return modelOf(options, agent, model)?.label ?? resolveModelOption(agent, model, null)?.label ?? model;
}

const shortModelLabel = (label: string) => label.replace(/^Claude\s+/i, "");
const modelFamily = (label: string) => shortModelLabel(label).replace(/\s+[\d.]+$/, "");

/** Beside a Fast switch that cannot be used: "Opus only". It names the chosen
 * agent's Fast models, or any agent's when that one has none, and a whole
 * family once when all of it is Fast. Null when there are too many to name. */
export function fastHint(options: BotOptions, agent: ModelChoice["agent"]): string | null {
  const own = options.agents.find((entry) => entry.id === agent)?.models ?? [];
  const models = own.some((model) => model.supportsFast) ? own : options.agents.flatMap((entry) => entry.models);
  const wholeFamily = (family: string) => models.every((model) => model.supportsFast || modelFamily(model.label) !== family);
  const names = new Set(models.filter((model) => model.supportsFast).map((model) => {
    const family = modelFamily(model.label);
    return wholeFamily(family) ? family : shortModelLabel(model.label);
  }));
  return names.size === 1 || names.size === 2 ? `${[...names].join(" and ")} only` : null;
}

/** The model pill: the short model name, its effort and Fast. */
export function modelSummary(label: string, effort: string | null, fast: boolean, agent: string | null = null): string {
  return [shortModelLabel(label), effort ? botEffortLabel(agent, effort) : null, fast ? "Fast" : null].filter(Boolean).join(" ");
}

/** A saved Bot's model in the chat catalog's words, without waiting on the
 * organization's options: "Opus 5.5 1M Medium". Unknown ids stay as stored. */
export function profileModelSummary(agent: string, model: string, effort: string | null, fast: boolean): string {
  const label = resolveModelOption(agent, model, null)?.label ?? model;
  return modelSummary(displayModelLabel(agent, label), effort, fast, agent);
}

/** Effort in the chat composer's words; levels it does not know stay as sent. */
export function botEffortLabel(agent: string | null, effort: string): string {
  return effortLabel(agent, effort as ChatEffort);
}

// ── Send outcomes ───────────────────────────────────────────

/** What blocks a pending send, and the one action that resolves it. Unknown
 * receipts are checked by repeating the same key and text, never by a fresh send. */
export type SendBlocker =
  | { kind: "offline" }
  | { kind: "unconfirmed" }
  | { kind: "unavailable"; message: string }
  | { kind: "reconnect"; agent: string | null }
  | { kind: "project" }
  | { kind: "failed"; message: string };

export function sendBlocker(error: unknown): SendBlocker {
  if (error instanceof ControlPlaneError) {
    if (error.code === "agent_login_required") return { kind: "reconnect", agent: error.agent ?? null };
    if (error.code === "project_changed") return { kind: "project" };
    if (error.code === "bot_delivery_unavailable") return { kind: "unavailable", message: "Delivery isn’t available" };
    if (outcomeUnknown(error)) return { kind: "unconfirmed" };
    return { kind: "failed", message: error.message || "Couldn’t send" };
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) return { kind: "offline" };
  // A network failure or timeout leaves the receipt unknown.
  return { kind: "unconfirmed" };
}

export const BLOCKER_TITLE: Record<SendBlocker["kind"], string> = {
  offline: "You’re offline",
  unconfirmed: "Delivery unconfirmed",
  unavailable: "Delivery isn’t available",
  reconnect: "Agent disconnected",
  project: "Project changed",
  failed: "Not sent",
};

/** The card's title; a disconnected agent is named, as the approved card does. */
export function blockerTitle(blocker: SendBlocker): string {
  if (blocker.kind === "reconnect") {
    const agent = blocker.agent ? blocker.agent.charAt(0).toUpperCase() + blocker.agent.slice(1) : null;
    return agent ? `${agent} is disconnected` : BLOCKER_TITLE.reconnect;
  }
  return BLOCKER_TITLE[blocker.kind];
}

/** Refused for lack of access to a repository. A sign-in that ended (401) or Pro
 * that ended refuses everything and proves nothing here. */
export function isRefused(error: unknown): boolean {
  return error instanceof ControlPlaneError && error.status === 403 && error.code !== "pro_required";
}

/** The account itself no longer lists the organization. An answer without the
 * account's own organization is unfinished and proves nothing. */
export function membershipEnded(me: Me | null, scope: { userId: string; organizationId: string }): boolean {
  if (me?.user.id !== scope.userId) return false;
  const organizations = me.organizations ?? me.teams;
  return organizations.some((entry) => entry.isPersonal) && !organizations.some((entry) => entry.id === scope.organizationId);
}

export function isMissing(error: unknown): boolean {
  return error instanceof ControlPlaneError && error.status === 404;
}

/** The service no longer offers the model a request names. */
export function isModelGone(error: unknown): boolean {
  return error instanceof ControlPlaneError && error.code === "bot_model_unavailable";
}

export function isRevisionConflict(error: unknown): boolean {
  return error instanceof ControlPlaneError && error.status === 409 &&
    (error.code === "bot_revision_conflict" || error.code === "revision_conflict" || error.code === "conflict");
}

/** The Bot is already past this action, for example paused elsewhere. */
export function isLifecycleConflict(error: unknown): boolean {
  return error instanceof ControlPlaneError && error.status === 409 && error.code === "bot_lifecycle_conflict";
}

/** A lost answer, a timeout or a server fault: the write may have happened. */
export function outcomeUnknown(error: unknown): boolean {
  return !(error instanceof ControlPlaneError) || error.status >= 500 || error.status === 0 || error.status === 408;
}

export function errorText(error: unknown, fallback: string): string {
  if (error instanceof ControlPlaneError && error.message) return error.message;
  return fallback;
}

// ── Thread grouping ─────────────────────────────────────────

/** Thread entries in order, with a day stamp before the first message of each day. */
export type ThreadEntry =
  | { kind: "stamp"; key: string; label: string }
  | { kind: "message"; key: string; message: BotMessage; lastOfRun: boolean }
  /** This request went out with another model than the one before it. */
  | { kind: "switch"; key: string; choice: ModelChoice };

export function threadEntries(messages: readonly BotMessage[], now = Date.now()): ThreadEntry[] {
  const out: ThreadEntry[] = [];
  let day = "";
  let previous: ModelChoice | null | undefined;
  messages.forEach((message, index) => {
    const at = new Date(message.createdAt);
    const thisDay = Number.isNaN(at.getTime()) ? "" : at.toDateString();
    if (thisDay && thisDay !== day) {
      day = thisDay;
      out.push({ kind: "stamp", key: `stamp:${thisDay}`, label: dayStamp(at, now) });
    }
    const next = messages[index + 1];
    out.push({ kind: "message", key: message.id, message, lastOfRun: !next || next.role !== message.role });
    if (message.role !== "user") return;
    // Said only when both are known.
    if (previous && message.choice && !sameModel(previous, message.choice))
      out.push({ kind: "switch", key: `switch:${message.id}`, choice: message.choice });
    previous = message.choice;
  });
  return out;
}

const timeOf = (at: Date) => at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** When the conversation on screen was read: the time, with its day only when that isn't today. */
export function offlineLabel(readAt: number, now = Date.now()): string {
  const at = new Date(readAt);
  const when = at.toDateString() === new Date(now).toDateString() ? timeOf(at) : dayStamp(at, now).replace("Yesterday", "yesterday");
  return `Offline · history from ${when}`;
}

function dayStamp(at: Date, now: number): string {
  const time = timeOf(at);
  const today = new Date(now);
  const yesterday = new Date(now - 86_400_000);
  if (at.toDateString() === today.toDateString()) return `Today at ${time}`;
  if (at.toDateString() === yesterday.toDateString()) return `Yesterday at ${time}`;
  return `${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })} at ${time}`;
}

/** History puts the status on the user's request; a bot message may carry one too. */
const gotNoAnswer = (message: BotMessage) => message.status === "failed" && (message.role === "user" || !message.text.trim());
/** The request never began: the card above the composer says why, where there is something to do. */
const neverStarted = (message: BotMessage) => message.failureReason === "wake_failed" || message.failureReason === "start_failed";

/** What isn't an error stays a small line with the request. */
export function turnOutcome(message: BotMessage): string | null {
  if (message.status === "cancelled") return "Stopped";
  return gotNoAnswer(message) && neverStarted(message) ? "No answer" : null;
}

/** An error after a request, for the card and in the words a session has for it. `own` is the Bot's
 * agent, for a message that doesn't name the one it went to. */
export function turnFailure(message: BotMessage, own: ModelChoice["agent"] = "claude"): TurnFailure | null {
  if (message.status === "interrupted")
    return { kind: "transport-closed", message: "The worker restarted before this turn finished.", newChatAllowed: false };
  if (!gotNoAnswer(message) || neverStarted(message)) return null;
  if (message.failureReason !== "auth-required")
    return { kind: "protocol-error", message: "The agent could not complete this request.", newChatAllowed: false };
  const provider = message.choice?.agent ?? own;
  const cloud: CloudProviderFailure = { source: "provider", provider, reason: "auth-required" };
  return { kind: "auth-required", message: cloudFailureMessage(cloud), newChatAllowed: false, remedy: "sign-in", provider, cloud };
}
